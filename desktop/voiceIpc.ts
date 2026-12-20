import { DesktopVoiceRequest, DesktopVoiceResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as LoopbackTunnel from "../../preview/LoopbackTunnel.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";
import { VoiceClient, voicePort } from "./voiceClient.ts";

const clients = new Map<string, VoiceClient>();

export const desktopVoice = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.DESKTOP_VOICE_CHANNEL,
  payload: DesktopVoiceRequest,
  result: DesktopVoiceResult,
  handler: Effect.fn("desktop.ipc.voice")(function* (input) {
    const tunnel = yield* LoopbackTunnel.LoopbackTunnel;
    const { environmentId } = input;
    const client = clients.get(environmentId) ?? new VoiceClient();
    clients.set(environmentId, client);
    const resolvePort = Effect.gen(function* () {
      if (yield* tunnel.sharesLoopback(environmentId)) return voicePort;
      return (yield* tunnel.forward({ environmentId, remotePort: voicePort })).localPort;
    });
    return yield* Effect.promise(() =>
      client
        .run(input, () => Effect.runPromise(resolvePort))
        .catch(() => ({ state: "failed" as const })),
    );
  }),
});
