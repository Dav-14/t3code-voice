#!/usr/bin/env node
// Codex app-server stand-in. Only T3 can assign a run or grant a tool call.
import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

if (process.argv.includes("--version")) {
  console.log("codex-cli 0.177.4");
  process.exit();
}
const root = dirname(process.argv[1]);
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const model = "gpt-6.1-terra";
const configurations = new Map();
const workTurns = new Map();
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function mcp(server) {
  const url = new URL(server.url);
  if (url.origin !== "ISOLATED_T3_ORIGIN" || url.port === "3773") throw Error("not isolated");
  const headers = {
    ...server.http_headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  let id = 0;
  async function request(method, params) {
    const response = await fetch(url, {
      method: "POST",
      headers,
      redirect: "error",
      body: JSON.stringify({ jsonrpc: "2.0", ...(params && { id: ++id }), method, params }),
    });
    if (!response.ok) throw Error("http");
    const session = response.headers.get("mcp-session-id");
    if (session) headers["mcp-session-id"] = session;
    const body = await response.text();
    if (!params) return;
    const value = body.startsWith("{")
      ? body
      : body
          .split("\n")
          .find((x) => x.startsWith("data:"))
          ?.slice(5);
    return JSON.parse(value).result;
  }
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "voice-it", version: "0.1.0" },
  });
  headers["mcp-protocol-version"] = "2025-06-18";
  await request("notifications/initialized");
  return (name, args) => request("tools/call", { name, arguments: args });
}

async function probe(threadId, config) {
  const socket = createConnection(join(root, "probe.sock"));
  const report = (msg) => socket.write(`${JSON.stringify(msg)}\n`);
  const lines = createInterface({ input: socket });
  report({ threadId });
  try {
    const call = await mcp(config["mcp_servers.t3-code"]);
    const direct = await mcp(config["mcp_servers.t3-code-direct"]);
    for await (const line of lines) {
      const { name, args } = JSON.parse(line);
      const invoke = ["delegate_task", "t3_thread_wait"].includes(name) ? direct : call;
      const result = await invoke(name, args);
      if (result?.isError) {
        const code = JSON.parse(result.content[0].text).code;
        report({ code });
      } else {
        const data = result?.structuredContent;
        report({
          ok: !!data,
          threadId: data?.threadId,
          model: data?.modelSelection?.model,
          runtimeMode: data?.thread?.runtimeMode,
          pendingRequests: data?.thread?.pendingRequestCount,
          childThreadId: data?.childThreadId,
          childRunId: data?.childRunId,
          taskId: data?.taskId,
          parentThreadId: data?.thread?.parentThreadId,
          providerInstanceId: data?.thread?.providerInstanceId,
          activeRunId: data?.thread?.activeRunId,
          status: data?.thread?.status ?? data?.status,
          results: data?.items
            ?.filter(
              (item) =>
                item.type === "assistant_message" &&
                ["fixture alpha", "fixture beta"].includes(item.text),
            )
            .map((item) => ({ runId: item.runId, text: item.text })),
          answered: data?.items?.some(
            (item) => item.type === "assistant_message" && item.text === "fixture answer",
          ),
        });
      }
    }
  } catch {
    report({ code: "fixture_error" });
  }
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params = {} } = JSON.parse(line);
  if (id === undefined) continue;
  const reply = (result) => send({ id, result });
  if (method === "initialize")
    reply({
      userAgent: "fixture/0.177.4",
      codexHome: root,
      platformFamily: "unix",
      platformOs: "linux",
    });
  else if (method === "account/read")
    reply({ account: { type: "apiKey" }, requiresOpenaiAuth: false });
  else if (method === "model/list")
    reply({
      data: [
        {
          id: model,
          model,
          displayName: model,
          description: "fixture",
          hidden: false,
          isDefault: true,
          defaultReasoningEffort: "low",
          supportedReasoningEfforts: [{ reasoningEffort: "low", description: "low" }],
          inputModalities: ["text"],
          supportsPersonality: false,
        },
      ],
      nextCursor: null,
    });
  else if (method === "skills/list" || method === "mcpServerStatus/list")
    reply({ data: [], nextCursor: null });
  else if (method === "thread/start" || method === "thread/resume") {
    const threadId = params.threadId ?? randomUUID();
    configurations.set(threadId, params.config);
    const cwd = params.cwd;
    const now = nowSeconds();
    const thread = {
      id: threadId,
      sessionId: threadId,
      preview: "",
      projectId: null,
      ephemeral: false,
      modelProvider: "openai",
      createdAt: now,
      updatedAt: now,
      status: { type: "idle" },
      path: join(root, threadId),
      cwd,
      cliVersion: "0.177.4",
      source: "vscode",
      turns: [],
    };
    reply({
      thread,
      model,
      modelProvider: "openai",
      cwd,
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "dangerFullAccess" },
      reasoningEffort: "low",
    });
  } else if (method === "turn/start") {
    const { threadId } = params;
    const turn = {
      id: randomUUID(),
      items: [],
      status: "inProgress",
      error: null,
      startedAt: nowSeconds(),
      completedAt: null,
      durationMs: null,
    };
    reply({ turn });
    send({ method: "turn/started", params: { threadId, turn } });
    const finish = () =>
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...turn, status: "completed", completedAt: nowSeconds() } },
      });
    const text = params.input[0]?.text ?? "";
    if (text.startsWith("T3VOICE:")) {
      finish();
      void probe(threadId, configurations.get(threadId));
    } else if (text.startsWith("T3VOICE-WORK:")) {
      // The test releases the turn through T3's normal interrupt path.
      workTurns.set(turn.id, turn);
    } else {
      const job = /check-full-access (alpha|beta)/.exec(text)?.[1];
      const answer = () => {
        const item = { type: "agentMessage", id: randomUUID(), text: "", phase: "final_answer" };
        send({ method: "item/started", params: { threadId, turnId: turn.id, item } });
        // Check the policy T3 actually sent to Codex, independently of thread metadata.
        const policy = params.approvalPolicy?.granular;
        const fullAccess =
          params.sandboxPolicy?.type === "dangerFullAccess" &&
          policy?.mcp_elicitations === true &&
          policy.rules === false &&
          policy.request_permissions === false &&
          policy.sandbox_approval === false &&
          policy.skill_approval === false;
        item.text =
          text.includes("check-full-access") && !fullAccess
            ? "unexpected policy"
            : `fixture ${job ?? "answer"}`;
        send({
          method: "item/agentMessage/delta",
          params: { threadId, turnId: turn.id, itemId: item.id, delta: item.text },
        });
        send({ method: "item/completed", params: { threadId, turnId: turn.id, item } });
        turn.items.push(item);
        finish();
      };
      // Keep reading app-server traffic while T3 starts the other child.
      if (job) {
        const gate = createConnection(join(root, `${job}.sock`));
        gate.once("data", () => {
          gate.end();
          answer();
        });
      } else answer();
    }
  } else if (method === "turn/interrupt") {
    reply({});
    send({
      method: "turn/completed",
      params: {
        threadId: params.threadId,
        turn: { ...workTurns.get(params.turnId), status: "interrupted", completedAt: nowSeconds() },
      },
    });
  } else reply({});
}
