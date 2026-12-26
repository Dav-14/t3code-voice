import { randomBytes } from "node:crypto";
import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { isAbsolute, join } from "node:path";
import type { Clock } from "../../ports/clock.ts";
import {
  type VoiceEngine,
  VoiceEngineError,
  type VoiceEvent,
  type VoiceSession,
  type VoiceSessionRequest,
} from "../../ports/voiceEngine.ts";

import { type Binding, validCodexId, voiceLease } from "./voiceContinuity.ts";

interface Options {
  continuityDirectory?: string;
  fullAccess: boolean;
  directory: string;
  launch: (request: VoiceSessionRequest, nonce: string, resume?: Binding) => Promise<string>;
  local: VoiceEngine & {
    listVoices(): Promise<string[]>;
    listModels(): Promise<{ model: string; efforts: string[] }[]>;
  };
  clock: Clock;
}

const OPEN_MS = 55_000;
const STOP_MS = 10_000;
const MAX_RECORD = 128 * 1024;

function prompt(instructions: string, fullAccess: boolean) {
  // Keep the user's voice style. The standalone engine's catalogue and tool policy do not apply.
  const lines = instructions.split("\n");
  const index = lines.findIndex(
    (line) => line.startsWith("Ses projets T3 : ") || line.startsWith("Aucun projet n'est connu"),
  );
  return [
    ...(index < 0 ? lines : lines.slice(0, index)),
    "Pour vérifier un fait, utiliser un MCP ou une compétence, délègue à Codex dans ce fil. Rapporte seulement le résultat vérifié. Si un accès manque, dis-le.",
    fullAccess
      ? "Exécute les demandes explicites sans confirmation vocale supplémentaire."
      : "Avant toute modification, envoi ou lancement de tâche, explique précisément l’action et attends un oui explicite.",
    "Respecte les autorisations de T3. Ne demande et ne lis jamais de code MFA ni de secret à voix haute. Pour les opérations qui nécessitent un mot de passe, passe par T3 Approvals si disponible. Ne demande jamais de saisie dans Voice. Sans confirmation réelle du service, ne prétends ni avoir envoyé une demande ni avoir exécuté l’action. Si le service est indisponible, dis-le. Un ancien transcript ne vaut jamais autorisation.",
    "Si tu entends stop ou attends, cesse de parler sans interrompre une tâche.",
  ].join("\n");
}

export class SharedVoiceEngine implements VoiceEngine {
  readonly model = "gpt-live-1-t3";
  readonly billing = "plan_quota";
  readonly usdPerMinute = 0;
  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
  }
  listModels() {
    return this.options.local.listModels();
  }
  listVoices() {
    return this.options.local.listVoices();
  }

  async openSession(
    request: VoiceSessionRequest,
    onEvent: (event: VoiceEvent) => void,
  ): Promise<VoiceSession> {
    if (request.preview) return this.options.local.openSession(request, onEvent);
    const { clock, directory, launch, fullAccess } = this.options;
    const startedAt = clock.now();
    let negotiatingAt = startedAt;
    const lease =
      this.options.continuityDirectory && request.continuity
        ? voiceLease(this.options.continuityDirectory, clock, fullAccess, request.continuity)
        : undefined;
    let resume: Binding | undefined;
    try {
      resume = lease?.claim();
    } catch {
      throw new VoiceEngineError("Voice recovery unavailable.");
    }
    const nonce = randomBytes(16).toString("hex");
    const path = join(directory, `${nonce}.sock`);
    // Node can silently truncate long Unix socket addresses.
    if (!isAbsolute(path) || Buffer.byteLength(path) > 103)
      throw new VoiceEngineError("Invalid voice socket path.");
    return new Promise<VoiceSession>((resolve, reject) => {
      const listener = createServer();
      let socket: Socket | undefined;
      let state: "connecting" | "ready" | "starting" | "live" | "stopping" | "ended" = "connecting";
      let launched = false;
      let thread: string | undefined;
      let codex: string | undefined;
      let interrupted = false;
      let done!: () => void;
      const completion = new Promise<void>((ok) => {
        done = ok;
      });
      let cancel = clock.schedule(OPEN_MS, fail);

      function finish(reason: "failed" | "closed") {
        if (state === "ended") return;
        const active = state === "live" || state === "stopping";
        state = "ended";
        lease?.end(interrupted || (active && reason === "failed"));
        cancel();
        if (listener.listening) listener.close();
        socket?.destroy();
        done();
        if (active) onEvent({ type: "closed", reason });
        else reject(new VoiceEngineError("Could not open the T3 voice connection."));
      }
      function fail() {
        finish("failed");
      }
      function send(message: object) {
        const line = `${JSON.stringify(message)}\n`;
        if (!socket?.writable || socket.writableLength + Buffer.byteLength(line) > MAX_RECORD)
          return fail();
        socket.write(line);
      }
      function start() {
        if (state !== "ready" || !launched) return;
        if (resume && (thread !== resume.thread || codex !== resume.codex)) return fail();
        state = "starting";
        negotiatingAt = clock.now();
        send({
          type: "start",
          sdp: request.sdpOffer,
          voice: request.codexVoice,
          prompt: prompt(request.instructions, fullAccess),
          archive: request.archiveVoice === true,
          ...(resume &&
            request.archiveVoice &&
            request.previousSpeech && { history: request.previousSpeech }),
        });
      }
      function close(incomplete = false) {
        if (state === "live") {
          interrupted = incomplete;
          state = "stopping";
          cancel = clock.schedule(STOP_MS, fail);
          send({ type: "stop", ...(incomplete && { incomplete: true }) });
        }
        return completion;
      }

      async function read(peer: Socket) {
        let pending = "";
        peer.setEncoding("utf8");
        for await (const chunk of peer) {
          pending += chunk;
          let end = pending.indexOf("\n");
          while (end >= 0) {
            if (end > MAX_RECORD || Buffer.byteLength(pending.slice(0, end)) > MAX_RECORD)
              return fail();
            const msg = JSON.parse(pending.slice(0, end));
            pending = pending.slice(end + 1);
            if (state === "connecting" && msg.type === "ready") {
              if (validCodexId(msg.codex)) codex = msg.codex;
              state = "ready";
              start();
            } else if (
              state === "starting" &&
              msg.type === "sdp" &&
              typeof msg.sdp === "string" &&
              msg.sdp.startsWith("v=0")
            ) {
              if (lease && thread && codex) lease.save({ thread, codex });
              state = "live";
              cancel();
              resolve({
                startup: {
                  providerMs: negotiatingAt - startedAt,
                  negotiationMs: clock.now() - negotiatingAt,
                },
                sdpAnswer: msg.sdp,
                archivesConversation: request.archiveVoice === true,
                speak(text) {
                  if (state === "live") send({ type: "speak", text });
                },
                // T3 owns all tool calls on the dedicated thread.
                resolveToolCall() {},
                close,
              });
              // The core installs its handler after openSession resolves. Speech
              // can be bundled with the answer in the same socket read.
              await new Promise<void>((ok) => setImmediate(ok));
            } else if (
              (state === "live" || state === "stopping") &&
              msg.type === "speech" &&
              (msg.speaker === "user" || msg.speaker === "assistant") &&
              typeof msg.text === "string"
            ) {
              if (msg.text) onEvent({ type: "speech", speaker: msg.speaker, text: msg.text });
            } else if (msg.type === "closed") {
              return finish(msg.reason === "closed" ? "closed" : "failed");
            } else return fail();
            end = pending.indexOf("\n");
          }
          if (Buffer.byteLength(pending) > MAX_RECORD) return fail();
        }
        fail();
      }

      listener.on("error", fail);
      listener.on("connection", (peer) => {
        if (socket || state === "ended") {
          peer.destroy();
          return;
        }
        socket = peer;
        listener.close();
        peer.on("error", fail);
        read(peer).catch(fail);
      });
      try {
        listener.listen(path, async () => {
          if (state === "ended") {
            listener.close();
            return;
          }
          try {
            // The socket lives on an emptyDir private to the two containers.
            // Their UIDs differ. The listener disappears on the first connection.
            chmodSync(path, 0o666);
            thread = await launch(request, nonce, resume);
            launched = true;
            start();
          } catch {
            fail();
          }
        });
      } catch {
        fail();
      }
    });
  }
}
