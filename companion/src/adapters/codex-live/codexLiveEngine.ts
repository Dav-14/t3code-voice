// VoiceEngine adapter for Codex's realtime voice, on the ChatGPT login of the user the
// companion runs as: its minutes draw from the plan's quota, not from the API key (#56).
//
// Each session runs its own `codex app-server`. The adapter starts a dedicated Codex
// thread: no shell, read-only sandbox, and the companion's tools as Codex dynamic tools. It
// then starts a realtime session on that thread over WebRTC with the iPhone's SDP offer.
// The voice model can only hand requests to the Codex thread; the thread calls the
// companion's tools (`item/tool/call`), and its final answer is spoken back with
// `thread/realtime/appendSpeech`.

import {
  type VoiceEngine,
  VoiceEngineError,
  type VoiceEvent,
  type VoiceSession,
  type VoiceSessionRequest,
} from "../../ports/voiceEngine.ts";
import {
  ANSWER_TIMEOUT_MS,
  type CodexAppServerOptions,
  type CodexRpc,
  startPinnedCodex,
  type WireJson,
  withTimeout,
} from "./codexRpc.ts";

import type { VoiceReview } from "./voiceReview.ts";

export interface CodexLiveEngineOptions extends CodexAppServerOptions {
  /** The Codex model of the thread, e.g. "gpt-6.1-terra". */
  threadModel: string;
  /** The thread's reasoning effort, e.g. "low". */
  threadReasoningEffort: string;
  review?: VoiceReview;
  reviewFailed?: () => void;
}

/** OpenAI may take this long to answer the offer (spec #15, `POST /sessions`). */
const SDP_ANSWER_TIMEOUT_MS = 15_000;

type ModelChoice = { model: string; efforts: string[] };

async function readModels(rpc: CodexRpc): Promise<ModelChoice[]> {
  const models = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let cursor: string | null = null;
  while (true) {
    const page = await rpc.request("model/list", { cursor, includeHidden: false });
    if (!Array.isArray(page?.data)) throw new Error("Invalid Codex model list.");
    for (const item of page.data) {
      const model = item?.model;
      if (item?.hidden || typeof model !== "string" || !model.trim()) continue;
      if (!Array.isArray(item.supportedReasoningEfforts)) continue;
      const efforts = models.get(model) ?? new Set<string>();
      for (const choice of item.supportedReasoningEfforts) {
        const effort = choice?.reasoningEffort;
        if (typeof effort === "string" && effort.trim()) efforts.add(effort);
      }
      if (efforts.size > 0) models.set(model, efforts);
    }
    cursor = page.nextCursor ?? null;
    if (cursor === null) break;
    if (typeof cursor !== "string" || seen.has(cursor))
      throw new Error("Invalid Codex model cursor.");
    seen.add(cursor);
  }
  return Array.from(models, ([model, efforts]) => ({ model, efforts: [...efforts] }));
}

async function readVoices(rpc: CodexRpc): Promise<string[]> {
  const response = await rpc.request("thread/realtime/listVoices", {});
  // The defaults and voice lists for older protocols do not apply to a V3 session.
  const voices = response?.voices?.v3;
  if (!Array.isArray(voices)) return [];
  return [
    ...new Set(
      voices.filter((voice): voice is string => typeof voice === "string" && voice.trim() !== ""),
    ),
  ];
}

export class CodexLiveEngine implements VoiceEngine {
  readonly model = "gpt-live-1-codex";
  readonly billing = "plan_quota";
  /** No money leaves: the minutes draw from the plan's quota. */
  readonly usdPerMinute = 0;
  private readonly options: CodexLiveEngineOptions;
  private pendingModels?: Promise<ModelChoice[]>;
  private pendingVoices?: Promise<string[]>;

  constructor(options: CodexLiveEngineOptions) {
    this.options = options;
  }

  listModels(): Promise<ModelChoice[]> {
    this.pendingModels ??= this.loadChoices(readModels, "model").finally(() => {
      this.pendingModels = undefined;
    });
    return this.pendingModels;
  }

  listVoices(): Promise<string[]> {
    this.pendingVoices ??= this.loadChoices(readVoices, "voice").finally(() => {
      this.pendingVoices = undefined;
    });
    return this.pendingVoices;
  }

  private async loadChoices<T>(read: (rpc: CodexRpc) => Promise<T>, kind: string): Promise<T> {
    const rpc = await startPinnedCodex(this.options);
    try {
      return await withTimeout(
        this.options.clock,
        ANSWER_TIMEOUT_MS,
        read(rpc),
        `codex did not return the ${kind} list in time`,
      );
    } finally {
      rpc.close();
    }
  }

  async openSession(
    request: VoiceSessionRequest,
    onEvent: (event: VoiceEvent) => void,
  ): Promise<VoiceSession> {
    let rpc: CodexRpc;
    try {
      rpc = await startPinnedCodex(
        this.options,
        request.preview ? undefined : request.skillsDirectory,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new VoiceEngineError(`Codex cannot be used: ${message}.`);
    }
    try {
      const review = request.archiveVoice && !request.preview ? this.options.review : undefined;
      const started = await withTimeout(
        this.options.clock,
        ANSWER_TIMEOUT_MS,
        rpc.request("thread/start", {
          ephemeral: !review,
          sandbox: "read-only",
          approvalPolicy: "never",
          model: request.codexModel ?? this.options.threadModel,
          config: {
            features: { shell_tool: false },
            // Codex starts the delegated turns itself: the effort is set on the thread.
            model_reasoning_effort:
              request.codexReasoningEffort ?? this.options.threadReasoningEffort,
          },
          developerInstructions: request.instructions,
          dynamicTools: (request.preview ? [] : request.tools).map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
          })),
        }),
        "codex did not start the thread in time",
      );
      const threadId = started?.thread?.id;
      if (typeof threadId !== "string") throw new Error("no thread id");
      const session = new CodexLiveSession({
        ...this.options,
        rpc,
        threadId,
        onEvent,
        preview: request.preview,
        review,
        initialThread: started.thread,
      });
      await session.start(request);
      return session;
    } catch (error) {
      rpc.close();
      const message = error instanceof Error ? error.message : String(error);
      throw new VoiceEngineError(`Codex refused the voice session: ${message}.`);
    }
  }
}

interface CodexLiveSessionOptions extends CodexLiveEngineOptions {
  preview?: boolean;
  initialThread: WireJson;
  rpc: CodexRpc;
  threadId: string;
  onEvent: (event: VoiceEvent) => void;
}

class CodexLiveSession implements VoiceSession {
  sdpAnswer = "";
  readonly archivesConversation: boolean;
  private readonly options: CodexLiveSessionOptions;
  private readonly rpc: CodexRpc;
  private readonly threadId: string;
  /** Tool calls of the Codex thread still waiting for a result, by call id. */
  private readonly pendingCalls = new Map<string, (result: WireJson) => void>();
  /** The last answer worth speaking in each running turn of the thread, by turn id. */
  private readonly answers = new Map<string, string>();
  private resolveSdp: (sdp: string) => void = () => {};
  private rejectSdp: (error: Error) => void = () => {};
  private ended = false;
  private resolveCompleted: () => void = () => {};
  private completed = new Promise<void>((resolve) => {
    this.resolveCompleted = resolve;
  });
  private stopping?: Promise<void>;
  /** Whether openSession returned this session: only then does the core hear it closed. */
  private opened = false;

  constructor(options: CodexLiveSessionOptions) {
    this.options = options;
    this.archivesConversation = !!options.review;
    this.rpc = options.rpc;
    this.threadId = options.threadId;
    this.rpc.onNotification((method, params) => this.receive(method, params));
    this.rpc.onRequest((method, params, reply) => this.answerRequest(method, params, reply));
    this.rpc.onExit(() => this.end("failed"));
  }

  async start(request: VoiceSessionRequest): Promise<void> {
    const sdp = new Promise<string>((resolve, reject) => {
      this.resolveSdp = resolve;
      this.rejectSdp = reject;
    });
    const realtime = this.rpc.request("thread/realtime/start", {
      threadId: this.threadId,
      outputModality: "audio",
      transport: { type: "webrtc", sdp: request.sdpOffer },
      version: "v3",
      ...(request.codexVoice ? { voice: request.codexVoice } : {}),
      clientManagedHandoffs: true,
      ...(this.options.review && { flushTranscriptTailOnSessionEnd: true }),
      includeStartupContext: false,
      // Replaces Codex's own voice prompt (a coding companion) with ours.
      prompt: request.instructions,
    });
    // Waiting on both at once: a failure of either one is always handled.
    const [, answer] = await withTimeout(
      this.options.clock,
      SDP_ANSWER_TIMEOUT_MS,
      Promise.all([realtime, sdp]),
      "codex did not answer the voice offer in time",
    );
    if (this.ended) throw new Error("Codex closed before the session opened.");
    this.sdpAnswer = answer;
    this.opened = true;
  }

  speak(text: string): void | Promise<void> {
    if (this.ended) return;
    const speech = this.rpc.request("thread/realtime/appendSpeech", {
      threadId: this.threadId,
      text,
    });
    if (this.options.preview) {
      return withTimeout(
        this.options.clock,
        ANSWER_TIMEOUT_MS,
        speech,
        "Codex did not accept the preview phrase in time.",
      ).then(() => {});
    }
    speech.catch(() => {});
  }

  resolveToolCall(callId: string, result: unknown): void {
    const reply = this.pendingCalls.get(callId);
    if (reply === undefined) return;
    this.pendingCalls.delete(callId);
    reply({ success: true, contentItems: [{ type: "inputText", text: JSON.stringify(result) }] });
  }

  close(): Promise<void> {
    if (this.ended) return this.completed;
    this.stopping ??= this.stop();
    return this.stopping;
  }

  private async stop() {
    // The stop acknowledgement can arrive before the last transcript segment.
    const stop = this.rpc.request("thread/realtime/stop", { threadId: this.threadId });
    await withTimeout(
      this.options.clock,
      ANSWER_TIMEOUT_MS,
      this.options.review ? Promise.race([stop.then(() => this.completed), this.completed]) : stop,
      "codex did not stop the session in time",
    ).catch(() => {});
    this.end("closed");
    await this.completed;
  }

  private end(reason: "closed" | "failed") {
    if (this.ended) return;
    this.ended = true;
    this.rejectSdp(new Error("the codex app-server stopped"));
    if (this.opened && this.options.review) {
      void this.finishReview(this.options.review)
        .catch(() => this.options.reviewFailed?.())
        .finally(() => {
          this.rpc.close();
          this.resolveCompleted();
        });
    } else {
      this.rpc.close();
      this.resolveCompleted();
    }
    if (this.opened) this.options.onEvent({ type: "closed", reason });
  }

  private async finishReview(review: VoiceReview) {
    const read = await withTimeout(
      this.options.clock,
      ANSWER_TIMEOUT_MS,
      this.rpc.request("thread/read", { threadId: this.threadId, includeTurns: false }),
      "could not read voice thread",
    ).catch(() => null);
    const thread = read?.thread ?? this.options.initialThread;
    if (
      thread.id !== this.threadId ||
      typeof thread.path !== "string" ||
      typeof thread.cwd !== "string"
    ) {
      throw new Error("Missing voice thread metadata.");
    }
    await review({ id: this.threadId, path: thread.path, cwd: thread.cwd });
  }

  private answerRequest(method: string, params: WireJson, reply: (result: WireJson) => void) {
    if (method === "item/tool/call" && params?.threadId === this.threadId) {
      if (this.options.preview) return reply({ success: false, contentItems: [] });
      const callId = params.callId;
      if (typeof callId !== "string" || typeof params.tool !== "string") {
        return reply({ success: false, contentItems: [] });
      }
      this.pendingCalls.set(callId, reply);
      this.options.onEvent({
        type: "tool_call",
        callId,
        name: params.tool,
        arguments: params.arguments ?? null,
      });
      return;
    }
    // The thread has no shell and no approval to give: anything else is refused.
    reply({ decision: "decline" });
  }

  private receive(method: string, params: WireJson) {
    if (params?.threadId !== this.threadId) return;
    if (
      this.options.preview &&
      method !== "thread/realtime/sdp" &&
      method !== "thread/realtime/error" &&
      method !== "thread/realtime/closed"
    )
      return;
    switch (method) {
      case "thread/realtime/sdp":
        if (typeof params.sdp === "string") this.resolveSdp(params.sdp);
        return;
      case "thread/realtime/transcript/delta":
        if (typeof params.delta !== "string" || params.delta === "") return;
        if (params.role === "user" || params.role === "assistant") {
          this.options.onEvent({ type: "speech", speaker: params.role, text: params.delta });
        }
        return;
      case "item/completed": {
        const spoken = speakableAnswer(params.item);
        if (spoken !== undefined && typeof params.turnId === "string") {
          this.answers.set(params.turnId, spoken);
        }
        return;
      }
      case "turn/completed": {
        const turnId = params.turn?.id;
        const answer = this.answers.get(turnId);
        this.answers.delete(turnId);
        if (answer !== undefined) this.speak(answer);
        return;
      }
      case "thread/realtime/error":
      case "thread/realtime/closed":
        this.end(method === "thread/realtime/error" ? "failed" : "closed");
        return;
    }
  }
}

/** The thread's final answer, without its commentary. */
function speakableAnswer(item: WireJson): string | undefined {
  if (item?.type !== "agentMessage" || typeof item.text !== "string") return undefined;
  if (item.phase === "commentary") return undefined;
  const text = item.text.trim();
  // Every non-empty answer is spoken, however long (decided by Thomas in #56).
  if (text === "") return undefined;
  return text;
}
