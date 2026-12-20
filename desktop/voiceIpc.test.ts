import { expect, it, vi } from "vitest";
import * as Effect from "effect/Effect";
import { LoopbackTunnel, LoopbackTunnelUnavailableError } from "../../preview/LoopbackTunnel.ts";
import { desktopVoice } from "./voiceIpc.ts";

it("binds voice to the selected environment and never guesses a route", async () => {
  const routes: string[] = [];
  const tunnel = LoopbackTunnel.of({
    route: () => Effect.void,
    resolveAccess: () => Effect.void,
    stopForward: () => Effect.void,
    forwards: Effect.succeed([]),
    subscribeForwards: () => Effect.void,
    sharesLoopback: (environmentId) =>
      environmentId === "offline"
        ? Effect.fail(new LoopbackTunnelUnavailableError({ environmentId }))
        : Effect.succeed(environmentId === "local"),
    forward: (input) => {
      routes.push(input.environmentId + ":" + input.remotePort);
      return Effect.succeed({ ...input, localPort: 49152 });
    },
  });
  const invoke = (environmentId: string, action: string) =>
    Effect.runPromise(
      desktopVoice.handler({ environmentId, action }).pipe(Effect.provideService(LoopbackTunnel, tunnel)),
    );
  const urls: string[] = [];
  using _fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    urls.push(String(url));
    return Response.json({ token: "a".repeat(43) });
  });
  expect(await invoke("remote", "pair")).toEqual({ state: "ready" });
  expect(await invoke("local", "status")).toMatchObject({ state: "authorize" });
  expect(await invoke("local", "pair")).toEqual({ state: "ready" });
  expect(await invoke("offline", "pair")).toEqual({ state: "failed" });
  await expect(invoke("remote", "arbitrary")).rejects.toBeDefined();
  expect(routes).toEqual(["remote:8787"]);
  expect(urls).toEqual(["http://127.0.0.1:49152/pair", "http://127.0.0.1:8787/pair"]);
});
