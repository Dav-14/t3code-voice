#!/usr/bin/env node
// Composition root: the only place that picks the real adapters and plugs them into the
// ports. Everything else depends on the ports.

import { join } from "node:path";
import { runCli } from "./adapters/cli/cli.ts";
import { startCodexAppServer } from "./adapters/codex-live/appServer.ts";
import { CodexLiveEngine } from "./adapters/codex-live/codexLiveEngine.ts";
import { CodexPlanQuota, SharedQuotaProbe } from "./adapters/codex-live/codexPlanQuota.ts";
import { DEFAULT_CODEX_VERSIONS } from "./adapters/codex-live/compatibility.ts";
import { SharedVoiceEngine } from "./adapters/codex-live/sharedVoice.ts";
import { voiceReviewQueue } from "./adapters/codex-live/voiceReview.ts";
import { defaultConfigDir, FileConfigStore } from "./adapters/config/fileConfigStore.ts";
import { RepositoryCatalog, sidecarPolicy } from "./adapters/config/repositoryCatalog.ts";
import { OpaqueTokenAuth } from "./adapters/device-auth/opaqueTokenAuth.ts";
import { GptLiveEngine } from "./adapters/gpt-live/gptLiveEngine.ts";
import { openAiTransport } from "./adapters/gpt-live/openAiTransport.ts";
import { startHttpApi } from "./adapters/http/httpApi.ts";
import { LogPushSender } from "./adapters/log-push/logPushSender.ts";
import { OpenAiSummarizer } from "./adapters/openai-summarizer/openAiSummarizer.ts";
import { openAiResponsesTransport } from "./adapters/openai-summarizer/openAiTransport.ts";
import { WebSocketT3Connector } from "./adapters/t3-websocket/connector.ts";
import {
  SqliteTaskRegistry,
  TASK_REGISTRY_FILE,
} from "./adapters/task-registry/sqliteTaskRegistry.ts";
import { FileTranscriptArchive } from "./adapters/transcript-archive/fileTranscriptArchive.ts";
import { systemClock } from "./core/clock.ts";
import { DeviceRepositories } from "./core/deviceRepositories.ts";
import { DevicePairing } from "./core/pairing.ts";

// `t3-voice status | head` closes stdout early; that is not an error.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(0);
  throw error;
});

const configDir = defaultConfigDir();
const store = new FileConfigStore(configDir);
const exportDir = process.env.T3VOICE_TRANSCRIPT_EXPORT_DIR;
const brainRepos = process.env.T3VOICE_BRAIN_REPOS;
const auth = new OpaqueTokenAuth(store);

const repositories = new DeviceRepositories({
  store,
  sidecar: sidecarPolicy(process.env.T3VOICE_SIDECAR),
  skills: new RepositoryCatalog(process.env.T3VOICE_SKILLS_REPOS),
  brains:
    brainRepos === undefined
      ? undefined
      : new RepositoryCatalog(brainRepos, FileTranscriptArchive.checkDirectory),
  archive: (directory) => new FileTranscriptArchive(directory),
  legacy: exportDir ? new FileTranscriptArchive(exportDir) : undefined,
});

const socketFullAccess = process.env.T3VOICE_SOCKET_FULL_ACCESS === "true";

process.exitCode = await runCli(process.argv.slice(2), {
  store,
  repositories,
  t3: new WebSocketT3Connector(socketFullAccess),
  startServer: (options) =>
    startHttpApi({
      ...options,
      auth,
      repositories,
      devicePairing: new DevicePairing({ store, auth }),
    }),
  voiceEngine: ({ apiKey, ...settings }) =>
    new GptLiveEngine({ transport: openAiTransport(apiKey), clock: systemClock, ...settings }),
  // Codex runs on the login of the user the service runs as (`codex login`).
  codexVoice: ({ model, reasoningEffort, acceptedVersions = DEFAULT_CODEX_VERSIONS }, launch) => {
    const appServer = { startAppServer: startCodexAppServer, clock: systemClock, acceptedVersions };
    const local = new CodexLiveEngine({
      ...appServer,
      ...(repositories.managedByServer &&
        process.env.T3VOICE_REVIEW_QUEUE && {
          review: voiceReviewQueue(process.env.T3VOICE_REVIEW_QUEUE, process.env.CODEX_HOME ?? ""),
          reviewFailed: () => console.error("t3-voice: could not queue private voice review."),
        }),
      threadModel: model,
      threadReasoningEffort: reasoningEffort,
    });
    const directory = process.env.T3VOICE_SOCKET_DIR;
    const project = process.env.T3VOICE_SOCKET_PROJECT;
    if (
      (directory !== undefined || project !== undefined) &&
      (!directory || !project || !repositories.managedByServer)
    ) {
      throw new Error(
        "Shared voice requires a socket directory, project and server-managed routing.",
      );
    }
    const quota = new CodexPlanQuota(appServer);
    return {
      requireCodex: Boolean(directory && project && socketFullAccess),
      engine:
        directory && project
          ? new SharedVoiceEngine({
              directory,
              fullAccess: socketFullAccess,
              serverInstructions: process.env.T3VOICE_SOCKET_INSTRUCTIONS,
              local,
              clock: systemClock,
              continuityDirectory: configDir,
              launch: (request, nonce, resume) => launch(project, request, nonce, resume),
            })
          : local,
      quota:
        directory && project
          ? new SharedQuotaProbe(quota, () => systemClock.now(), console.error)
          : quota,
    };
  },
  summarizer: ({ apiKey, model }) =>
    new OpenAiSummarizer({ transport: openAiResponsesTransport(apiKey), model }),
  pushSender: (log) => new LogPushSender(log),
  openTaskRegistry: () => SqliteTaskRegistry.open(join(configDir, TASK_REGISTRY_FILE)),
});
