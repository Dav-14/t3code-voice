// Translation from T3's wire shapes (orchestration protocol 2) to the companion's own types.
//
// T3 adds fields often and marks many as optional ("absent from older servers"), so every
// reader below tolerates missing fields and ignores unknown ones.

import { LIVE_RUN_STATUSES } from "../../core/awareness.ts";
import { scrubSecrets } from "../../core/secrets.ts";
import type {
  AgentSkill,
  LaunchThreadRequest,
  McpServerInfo,
  ModelSelection,
  Project,
  RepositoryInfo,
  SendMessageRequest,
  ShellEvent,
  T3Config,
  Thread,
  ThreadMessage,
  VoiceThreadRequest,
  VoiceTurnRequest,
} from "../../ports/t3Backend.ts";

/** T3's `defaultThreadEnvMode` values, in the companion's words. */
const THREAD_ENV_MODES: Record<string, Project["newThreadWorkspace"]> = {
  local: "project_folder",
  worktree: "new_worktree",
};

/** What T3 records as the origin of the threads and messages the companion sends. */
const CREATION_SOURCE = "mobile";

/** Untyped JSON as received from T3. Readers check each field they use. */
// biome-ignore lint/suspicious/noExplicitAny: wire JSON is checked field by field.
export type WireJson = any;

export function toProject(wire: WireJson): Project {
  return {
    id: String(wire.id),
    title: String(wire.title ?? ""),
    workspaceRoot: String(wire.workspaceRoot ?? ""),
    newThreadWorkspace: THREAD_ENV_MODES[wire.defaultThreadEnvMode] ?? null,
    defaultModel: toModelSelection(wire.defaultModelSelection),
  };
}

function toModelSelection(wire: WireJson): ModelSelection | null {
  // Older servers name the instance `provider`.
  const instanceId = wire?.instanceId ?? wire?.provider;
  if (typeof instanceId !== "string" || typeof wire?.model !== "string") return null;
  return { providerInstanceId: instanceId, model: wire.model };
}

export function toThread(wire: WireJson, location: "active" | "archive" = "active"): Thread {
  const pending = wire.pendingRuntimeRequest;
  const recovery = wire.limitRecovery;
  const backgroundTasks: WireJson[] = Array.isArray(wire.pendingBackgroundTasks)
    ? wire.pendingBackgroundTasks
    : [];
  return {
    id: String(wire.id),
    projectId: String(wire.projectId),
    title: String(wire.title ?? ""),
    status: String(wire.status ?? "idle"),
    activeRunStatus: wire.activityRunStatus ?? null,
    latestRunId: typeof wire.latestRunId === "string" ? wire.latestRunId : null,
    backgroundTaskKinds: backgroundTasks.map((task) => String(task?.kind)),
    settled: wire.settledOverride === "settled",
    providerInstanceId: String(wire.providerInstanceId ?? wire.modelSelection?.instanceId ?? ""),
    model: String(wire.modelSelection?.model ?? ""),
    branch: wire.branch ?? null,
    worktreePath: wire.worktreePath ?? null,
    pendingRequest: pending
      ? { id: String(pending.id), kind: String(pending.kind), blocking: pending.blocking !== false }
      : null,
    lastError: wire.lastError
      ? {
          message: String(wire.lastError),
          failureClass: wire.lastErrorClass ?? null,
          // T3 writes the limit recovery after the usage limit, so its time is the newer one.
          resumesAt: recovery?.resetAt ?? wire.usageLimitResetAt ?? null,
          autoResume: recovery?.autoResume === true,
        }
      : null,
    isSubagent: wire.lineage?.relationshipToParent === "subagent",
    archived: location === "archive" || wire.archivedAt != null,
    updatedAt: String(wire.updatedAt ?? ""),
  };
}

const SKILL_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9][a-zA-Z0-9_-]*)?$/;
const PROVIDER_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const CREDENTIAL =
  /\b(?:github_pat_|gh[pousr]_|xox[baprs]-|sk-)[\w-]+|(?:password|token|key|secret|credential)\s*[:=]|(?:bearer|dpop)\s+(?!\[redacted\])|@/i;

function skillDescription(value: unknown): string {
  if (typeof value !== "string") return "";
  const text = scrubSecrets(value.replace(/\s+/gu, " ").trim());
  // Only short prose is needed by the voice model. Leave links and paths on T3.
  if (CREDENTIAL.test(text)) return "";
  return text
    .split(" ")
    .filter((word) => !/[/\\]/.test(word))
    .join(" ")
    .slice(0, 240)
    .replace(/[\uD800-\uDBFF]$/, "");
}

// Only expose T3 server identifiers and effective flags. Transport summaries can contain private paths.
export function toMcpServers(wire: WireJson): McpServerInfo[] {
  if (!Array.isArray(wire?.mcpServers)) throw new Error("Missing MCP server list.");
  return wire.mcpServers.map((server: WireJson) => {
    if (
      typeof server?.name !== "string" ||
      !/^[a-z][a-z0-9_-]{0,47}$/.test(server.name) ||
      CREDENTIAL.test(server.name) ||
      typeof server.enabled !== "boolean"
    ) {
      throw new Error("Invalid MCP server list.");
    }
    return { name: server.name, enabled: server.enabled };
  });
}

export function toAgentSkills(wire: WireJson): AgentSkill[] {
  if (!Array.isArray(wire?.skills)) throw new Error("Invalid T3 skill catalogue.");
  const skills: AgentSkill[] = [];
  for (const skill of wire.skills) {
    if (
      skill?.enabled !== true ||
      skill.userInvocationOnly === true ||
      typeof skill.name !== "string" ||
      skill.name.length > 128 ||
      !SKILL_NAME.test(skill.name) ||
      CREDENTIAL.test(skill.name) ||
      !Array.isArray(skill.providers) ||
      !skill.providers.length ||
      !skill.providers.every((id: unknown) => typeof id === "string" && PROVIDER_ID.test(id))
    )
      continue;
    skills.push({
      name: skill.name,
      description: skillDescription(skill.description),
      providers: [...new Set<string>(skill.providers)],
    });
  }
  return skills;
}

export function toConfig(wire: WireJson): T3Config {
  const settings = wire.settings ?? {};
  const providers = Array.isArray(wire.providers) ? wire.providers : [];
  return {
    providers: providers.map((provider: WireJson) => ({
      instanceId: String(provider.instanceId),
      driver: String(provider.driver ?? ""),
      displayName: String(provider.displayName ?? provider.instanceId),
      enabled: provider.enabled !== false,
      status: String(provider.status ?? "unknown"),
      models: (Array.isArray(provider.models) ? provider.models : []).map((model: WireJson) => ({
        slug: String(model.slug),
        name: String(model.name ?? model.slug),
      })),
    })),
    defaultRuntimeMode: String(settings.defaultRuntimeMode ?? "full-access"),
    defaultModel: toModelSelection(settings.defaultModelSelection),
  };
}

/** Returns null for items the companion does not use ("synchronized", unknown kinds). */
export function toShellEvent(item: WireJson): ShellEvent | null {
  switch (item?.kind) {
    case "snapshot": {
      // A snapshot naming `resolvedRepositoryIdentityRoots` is not a full snapshot: it only
      // refreshes repository metadata for a few projects and lists no threads. The companion
      // does not use that metadata, so it skips it.
      if (item.resolvedRepositoryIdentityRoots !== undefined) return null;
      const snapshot = item.snapshot ?? {};
      return {
        type: "snapshot",
        sequence: Number(snapshot.snapshotSequence ?? 0),
        projects: (snapshot.projects ?? []).map(toProject),
        threads: [
          ...(snapshot.threads ?? []).map((thread: WireJson) => toThread(thread, "active")),
          ...(snapshot.archivedThreads ?? []).map((thread: WireJson) =>
            toThread(thread, "archive"),
          ),
        ],
      };
    }
    case "project.updated":
      return { type: "project.updated", sequence: item.sequence, project: toProject(item.project) };
    case "project.removed":
      return {
        type: "project.removed",
        sequence: item.sequence,
        projectId: String(item.projectId),
      };
    case "thread.updated":
      return {
        type: "thread.updated",
        sequence: item.sequence,
        thread: toThread(item.thread, item.location === "archive" ? "archive" : "active"),
      };
    case "thread.removed":
      return {
        type: "thread.removed",
        sequence: item.sequence,
        threadId: String(item.threadId),
        fromArchive: item.location === "archive",
      };
    default:
      return null;
  }
}

/**
 * Reads `vcs.listRefs`. The default branch is the one origin/HEAD names (T3 marks it
 * `isDefault`), else main or master, else the current branch.
 */
export function toRepositoryInfo(wire: WireJson): RepositoryInfo {
  if (wire?.isRepo !== true) return { isGitRepository: false, defaultBranch: null };
  const refs: WireJson[] = Array.isArray(wire.refs) ? wire.refs : [];
  const local = refs.filter((ref) => ref?.isRemote !== true && typeof ref?.name === "string");
  const remoteDefault = refs.find((ref) => ref?.isRemote === true && ref.isDefault === true);
  const fromRemote =
    typeof remoteDefault?.name === "string"
      ? remoteDefault.name.slice(String(remoteDefault.remoteName ?? "origin").length + 1)
      : undefined;
  const branch =
    local.find((ref) => ref.isDefault === true)?.name ??
    (fromRemote || undefined) ??
    local.find((ref) => ref.name === "main" || ref.name === "master")?.name ??
    local.find((ref) => ref.current === true)?.name ??
    null;
  return { isGitRepository: true, defaultBranch: branch };
}

const VOICE_PROVIDER = "codex_voice";

export function voiceProviderCreation(binaryPath: string) {
  return {
    patch: {},
    providerInstanceMutation: {
      operation: "create",
      instanceId: VOICE_PROVIDER,
      instance: {
        driver: "codex",
        displayName: "T3 Voice",
        enabled: true,
        config: { setupMode: "existing", binaryPath },
      },
    },
  };
}

export function hasVoiceProvider(settings: WireJson, binaryPath: string): boolean {
  const providers = settings?.providerInstances;
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    throw new Error("Missing T3 provider settings.");
  }
  if (!Object.hasOwn(providers, VOICE_PROVIDER)) return false;
  const provider = providers[VOICE_PROVIDER];
  const config = provider?.config;
  if (
    provider?.driver !== "codex" ||
    (provider.enabled ?? true) !== true ||
    (provider.environment !== undefined &&
      (!Array.isArray(provider.environment) || provider.environment.length !== 0)) ||
    config?.binaryPath !== binaryPath ||
    (config.setupMode ?? "existing") !== "existing" ||
    config.enabled === false ||
    config.homePath ||
    config.shadowHomePath ||
    config.launchArgs
  ) {
    throw new Error("T3 voice provider conflict. Check the codex_voice provider settings.");
  }
  return true;
}

export function toVoiceThreadInput(input: VoiceThreadRequest, fullAccess: boolean) {
  if (!/^[0-9a-f]{32}$/.test(input.nonce)) throw new Error("Invalid voice call identifier.");
  return {
    commandId: `voice-${input.nonce}`,
    creationSource: CREATION_SOURCE,
    projectId: input.projectId,
    title: "T3 Voice",
    generateTitle: false,
    modelSelection: {
      instanceId: VOICE_PROVIDER,
      model: input.model,
      options: { reasoningEffort: input.effort },
    },
    runtimeMode: fullAccess ? "full-access" : "approval-required",
    interactionMode: "default",
    workspaceStrategy: { type: "root" },
    initialMessage: {
      text: `T3VOICE:${input.nonce}\nRespond only with OK. Do not use any tools.`,
      attachments: [],
    },
  };
}

export function checkVoiceLaunch(answer: WireJson, expectedMode: string): string {
  const thread = answer?.projection?.thread;
  if (
    typeof answer?.threadId !== "string" ||
    !answer.threadId ||
    answer.resumed !== false ||
    thread?.runtimeMode !== expectedMode ||
    thread.modelSelection?.instanceId !== VOICE_PROVIDER
  )
    throw new Error("T3 did not confirm a new voice thread with the requested permissions.");
  return answer.threadId;
}

// Only an opaque reference crosses the app protocol. The dedicated provider
// consumes it once on the same live media connection, never on a new thread.
export function voiceTurnCommand(input: VoiceTurnRequest, projection: WireJson) {
  const thread = projection?.thread;
  const provider = projection?.providerThreads?.find(
    (row: WireJson) => row?.id === thread?.activeProviderThreadId,
  );
  if (
    !/^[0-9a-f]{32}$/.test(input.nonce) ||
    !/^[0-9a-f]{32}$/.test(input.requestId) ||
    !input.codex ||
    thread?.id !== input.threadId ||
    thread.projectId !== input.projectId ||
    thread.archivedAt !== null ||
    thread.runtimeMode !== "full-access" ||
    thread.interactionMode !== "default" ||
    thread.providerInstanceId !== VOICE_PROVIDER ||
    thread.modelSelection?.instanceId !== VOICE_PROVIDER ||
    !thread.activeProviderThreadId ||
    provider?.appThreadId !== input.threadId ||
    provider.providerInstanceId !== VOICE_PROVIDER ||
    provider.driver !== "codex" ||
    provider.nativeThreadRef?.nativeId !== input.codex ||
    provider.status !== "idle" ||
    !Array.isArray(projection.runs) ||
    projection.runs.some(
      (run: WireJson) => run.status === "queued" || LIVE_RUN_STATUSES.has(run.status),
    ) ||
    !Array.isArray(projection.runtimeRequests) ||
    projection.runtimeRequests.some((request: WireJson) => request.status === "pending")
  )
    throw new Error("Cannot safely start a voice turn.");
  const id = `voice-work-${input.nonce}-${input.requestId}`;
  return toMessageDispatch({
    threadId: input.threadId,
    commandId: id,
    messageId: id,
    mode: "queue",
    text: `T3VOICE-WORK:${input.nonce}:${input.requestId}`,
  });
}

export function toLaunchThreadInput(request: LaunchThreadRequest): WireJson {
  const { workspace } = request;
  return {
    commandId: request.commandId,
    creationSource: CREATION_SOURCE,
    projectId: request.projectId,
    title: request.title,
    // The title is a seed: T3 writes the real one from the prompt.
    generateTitle: true,
    modelSelection: { instanceId: request.model.providerInstanceId, model: request.model.model },
    runtimeMode: request.runtimeMode,
    interactionMode: "default",
    workspaceStrategy:
      workspace.type === "new_worktree"
        ? // From origin's copy of the branch, fetched first; the local one when there is no remote.
          { type: "worktree", baseRef: workspace.baseBranch, startFromOrigin: true }
        : { type: "root" },
    initialMessage: { text: request.prompt, attachments: [] },
  };
}

export function toMessageDispatch(request: SendMessageRequest): WireJson {
  return {
    type: "message.dispatch",
    commandId: request.commandId,
    threadId: request.threadId,
    messageId: request.messageId,
    text: request.text,
    attachments: [],
    // T3 overwrites createdBy with "user" for every client.
    createdBy: "user",
    creationSource: CREATION_SOURCE,
    // T3 starts the message now on an idle thread, and queues it after an active run.
    // "steer" asks it to deliver the message into the active run instead.
    dispatchMode: { type: "start_immediately" },
    ...(request.mode === "steer" ? { deliveryIntent: "steer" } : {}),
  };
}

/**
 * The runs to stop on a thread, from a thread projection: the one an agent works on now,
 * and those still waiting in the queue, which would start after it.
 */
export function runsToStop(projection: WireJson): { active: string | null; queued: string[] } {
  const runs: WireJson[] = Array.isArray(projection?.runs) ? projection.runs : [];
  const ids = (keep: (run: WireJson) => boolean) =>
    runs.filter((run) => keep(run) && typeof run.id === "string").map((run) => String(run.id));
  return {
    active: ids((run) => LIVE_RUN_STATUSES.has(run?.status))[0] ?? null,
    queued: ids((run) => run?.status === "queued"),
  };
}

/** The run that delivers the message, from a thread projection, or null. */
export function runOfMessage(
  projection: WireJson,
  messageId: string,
): { id: string; status: string } | null {
  const runs: WireJson[] = Array.isArray(projection?.runs) ? projection.runs : [];
  const run = runs.find((each) => each?.userMessageId === messageId);
  return typeof run?.id === "string" ? { id: run.id, status: String(run.status) } : null;
}

const MESSAGE_ROLES = new Set(["user", "assistant", "system"]);

/**
 * T3's own test for a workflow script with no `workflowScript` field: a user message that
 * starts with `export const meta`, maybe after comments.
 */
const WORKFLOW_SCRIPT = /^\s*(?:(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)\s*)*export\s+const\s+meta\b/;

/**
 * The messages of a thread projection, oldest first. Malformed ones are left out, and so are
 * workflow scripts: T3 shows them as code, not as conversation.
 */
export function toThreadMessages(projection: WireJson): ThreadMessage[] {
  const messages: WireJson[] = Array.isArray(projection?.messages) ? projection.messages : [];
  return messages
    .filter(
      (message) =>
        MESSAGE_ROLES.has(message?.role) &&
        typeof message.text === "string" &&
        typeof message.id === "string" &&
        !isWorkflowScript(message),
    )
    .map((message) => ({
      id: message.id,
      role: message.role,
      text: message.text,
      runId: typeof message.runId === "string" ? message.runId : null,
      createdAt: String(message.createdAt ?? ""),
    }))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

function isWorkflowScript(message: WireJson): boolean {
  if (typeof message.workflowScript === "boolean") return message.workflowScript;
  return message.role === "user" && WORKFLOW_SCRIPT.test(message.text);
}
