import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEFAULT_T3_PIN,
  SHARED_VOICE_T3_VERSIONS,
} from "../../src/adapters/t3-websocket/compatibility.ts";
import { WebSocketT3Connector } from "../../src/adapters/t3-websocket/connector.ts";
import { exchangeVoiceProviderCredential } from "../../src/adapters/t3-websocket/http.ts";
import {
  makeHttpTransport,
  WebSocketT3Backend,
} from "../../src/adapters/t3-websocket/webSocketBackend.ts";
import { findT3Binary, T3TestServer } from "./t3Server.ts";

const binary = findT3Binary();
test("only provider setup needs providers:manage, subsequent calls use the ordinary pairing", {
  skip: !binary && "no T3 binary",
}, async (t) => {
  const server = await T3TestServer.start(binary as string);
  const connections: WebSocketT3Backend[] = [];
  try {
    await server.addGitProject("Voice");
    const voiceProviderBinary = join(server.root, "codex");
    await writeFile(
      voiceProviderBinary,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.1.0"; else exit 1; fi\n',
      { mode: 0o700 },
    );
    const connect = async (token: string, voiceFullAccess = false) => {
      const backend = await WebSocketT3Backend.connect({
        transport: makeHttpTransport(server.baseUrl, token),
        pin: DEFAULT_T3_PIN,
        voiceProviderBinary,
        voiceFullAccess,
      });
      connections.push(backend);
      return backend;
    };
    const pairing = await new WebSocketT3Connector().pair(
      server.baseUrl,
      await server.createPairingLink(),
    );
    const ordinary = await connect(pairing.token);
    if (!SHARED_VOICE_T3_VERSIONS.includes(ordinary.serverInfo().version))
      return t.skip("shared voice requires a supported shared voice T3 version");
    const projectId = (await ordinary.listProjects())[0]?.id;
    assert.ok(projectId);
    await assert.rejects(ordinary.ensureVoiceProvider(), /providers:manage/);
    const link = await server.createPairingLink(["orchestration:read", "providers:manage"]);
    const setup = await exchangeVoiceProviderCredential(server.baseUrl, link);
    assert.ok(!setup.scopes.includes("orchestration:operate"));
    const installer = await connect(setup.token);
    await installer.ensureVoiceProvider();
    installer.close();
    await ordinary.ensureVoiceProvider();
    await ordinary.launchVoiceThread({
      projectId,
      nonce: "b2".repeat(16),
      model: "gpt-6.1-terra",
      effort: "low",
    });
    const full = await connect(pairing.token, true);
    await full.launchVoiceThread({
      projectId,
      nonce: "b3".repeat(16),
      model: "gpt-6.1-terra",
      effort: "low",
    });
  } finally {
    for (const backend of connections) backend.close();
    await server.stop();
  }
});
