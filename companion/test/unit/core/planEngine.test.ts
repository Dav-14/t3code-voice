// Seam 1: which engine a voice session opens on (#56). The plan engine (Codex on the ChatGPT
// plan) while 20 % or more of the plan's quota is left, the API engine otherwise. Through the
// session manager with a fake quota, two fake engines, a fake registry and a fake clock.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AnnouncementQueue } from "../../../src/core/announcementQueue.ts";
import { ShellState } from "../../../src/core/shellState.ts";
import { VoiceSessionManager } from "../../../src/core/voiceSessions.ts";
import type { PlanQuotaReading } from "../../../src/ports/planQuota.ts";
import type { UsageRecord } from "../../../src/ports/taskRegistry.ts";
import { project } from "../builders.ts";
import {
  FakeClock,
  FakePlanQuota,
  FakePushSender,
  FakeVoiceEngine,
  InMemoryTaskRegistry,
  settle,
  unusedVoiceTasks,
} from "../fakePorts.ts";

const MINUTE = 60_000;
const TODAY = "2026-10-26";

function quota(lowestRemainingPercent: number | null, limitReached = false): PlanQuotaReading {
  return { lowestRemainingPercent, limitReached };
}

function setup({
  reading = quota(80) as PlanQuotaReading | "unreadable",
  withApiEngine = true,
  connected = (): boolean => true,
  usage = [] as UsageRecord[],
} = {}) {
  const clock = new FakeClock();
  const apiEngine = new FakeVoiceEngine({ model: "gpt-live-1" });
  const planEngine = new FakeVoiceEngine({
    model: "gpt-live-1-codex",
    billing: "plan_quota",
    usdPerMinute: 0,
  });
  const planQuota = new FakePlanQuota();
  planQuota.reading = reading;
  const registry = new InMemoryTaskRegistry();
  for (const record of usage) registry.saveUsage(record);
  const shell = new ShellState();
  shell.apply({ type: "snapshot", sequence: 1, projects: [project("p1", "Joombo")], threads: [] });
  const logs: string[] = [];
  const announcements = new AnnouncementQueue({
    registry,
    shell: () => shell,
    push: new FakePushSender(),
    clock,
    log: () => {},
  });
  const sessions = new VoiceSessionManager({
    engine: withApiEngine ? apiEngine : null,
    plan: {
      listVoices: async () => ["rose"],
      engine: planEngine,
      quota: planQuota,
      minPercentLeft: 20,
    },
    shell: () => (connected() ? shell : null),
    tasks: unusedVoiceTasks(clock),
    announcements,
    registry,
    limits: { idleMinutes: 3, idleMinutesWhileTasksRun: 20, dailyBudgetUsd: 10 },
    budgetTimeZone: "Europe/Paris",
    isRevoked: async () => false,
    clock,
    log: (line) => logs.push(line),
  });
  return {
    clock,
    apiEngine,
    planEngine,
    planQuota,
    registry,
    sessions,
    logs,
    open: (deviceId = "d1") => sessions.open(deviceId, { sdpOffer: "v=0 offer", timeZone: null }),
  };
}

describe("picking the engine when a session opens", () => {
  test("opens on the plan engine when 20 % or more of the quota is left", async () => {
    const { apiEngine, planEngine, open } = setup({ reading: quota(20) });
    const result = await open();
    assert.equal(result.status, "opened");
    assert.equal(planEngine.sessions.length, 1);
    assert.equal(planEngine.last.request.sdpOffer, "v=0 offer");
    assert.equal(apiEngine.sessions.length, 0);
  });

  test("opens on the API engine when the lowest remaining quota is under 20 %", async () => {
    const { apiEngine, planEngine, logs, open } = setup({ reading: quota(19) });
    const result = await open();
    assert.equal(result.status, "opened");
    assert.equal(apiEngine.sessions.length, 1);
    assert.equal(planEngine.sessions.length, 0);
    assert.ok(logs.some((line) => line.includes("19 % of the plan's quota is left")));
  });

  test("opens on the API engine when the plan says a limit is reached", async () => {
    const { apiEngine, planEngine, open } = setup({ reading: quota(60, true) });
    await open();
    assert.equal(apiEngine.sessions.length, 1);
    assert.equal(planEngine.sessions.length, 0);
  });

  test("opens on the API engine when the plan reports no usable quota", async () => {
    const { apiEngine, planEngine, open } = setup({ reading: quota(null) });
    await open();
    assert.equal(apiEngine.sessions.length, 1);
    assert.equal(planEngine.sessions.length, 0);
  });

  test("opens on the API engine when the quota cannot be read", async () => {
    const { apiEngine, planEngine, logs, open } = setup({ reading: "unreadable" });
    await open();
    assert.equal(apiEngine.sessions.length, 1);
    assert.equal(planEngine.sessions.length, 0);
    assert.ok(logs.some((line) => line.includes("codex is not installed")));
  });

  test("opens on the API engine with the same offer when the plan engine fails", async () => {
    const { apiEngine, planEngine, logs, open } = setup();
    planEngine.failNextOpen = true;
    const result = await open();
    assert.equal(result.status, "opened");
    assert.equal(apiEngine.last.request.sdpOffer, "v=0 offer");
    assert.ok(logs.some((line) => line.includes("the plan engine failed to open")));
  });

  test("opens on the plan engine when no API key is set up", async () => {
    const { planEngine, open } = setup({ withApiEngine: false });
    const result = await open();
    assert.equal(result.status, "opened");
    assert.equal(planEngine.sessions.length, 1);
  });

  test("answers unavailable without an API key when the plan engine cannot be used", async () => {
    const { open } = setup({ withApiEngine: false, reading: quota(10) });
    const result = await open();
    assert.equal(result.status, "unavailable");
  });
});

function apiUsage(estimatedCostUsd: number): UsageRecord {
  return {
    sessionId: "earlier",
    engine: "gpt-live-1",
    billing: "usd",
    day: TODAY,
    startedAt: `${TODAY}T08:00:00.000Z`,
    minutes: estimatedCostUsd / 0.05,
    estimatedCostUsd,
  };
}

describe("the daily budget with a plan engine", () => {
  test("a session opens on the plan engine when the day's API budget is spent", async () => {
    const { planEngine, open } = setup({ usage: [apiUsage(10)] });
    const result = await open();
    assert.equal(result.status, "opened");
    assert.equal(planEngine.sessions.length, 1);
  });

  test("no session opens when the budget is spent and the plan engine cannot be used", async () => {
    const { apiEngine, open } = setup({ usage: [apiUsage(10)], reading: quota(5) });
    const result = await open();
    assert.equal(result.status, "budget_reached");
    assert.equal(apiEngine.sessions.length, 0);
  });

  test("minutes on the plan engine are recorded as quota minutes, at no cost", async () => {
    const { clock, registry, sessions, open } = setup();
    const result = await open();
    clock.advance(4 * MINUTE);
    await sessions.close("d1", (result as { sessionId: string }).sessionId);
    const [record] = registry.usageOn(TODAY);
    assert.equal(record?.billing, "plan_quota");
    assert.equal(record?.engine, "gpt-live-1-codex");
    assert.equal(record?.minutes, 4);
    assert.equal(record?.estimatedCostUsd, 0);
  });

  test("the end of a plan session is logged in minutes of quota, not in dollars", async () => {
    const { clock, sessions, logs, open } = setup();
    const result = await open();
    clock.advance(3 * MINUTE);
    await sessions.close("d1", (result as { sessionId: string }).sessionId);
    const ended = logs.find((line) => line.includes("ended after"));
    assert.equal(
      ended,
      "t3-voice: voice session of device d1 ended after 3.0 min on the plan's quota.",
    );
  });

  test("a long plan session does not spend the API budget", async () => {
    const { clock, apiEngine, planQuota, sessions, open } = setup();
    const first = await open("d1");
    // On GPT-Live, at $0.05 per minute, 300 minutes would cost $15: over the $10 budget.
    clock.advance(300 * MINUTE);
    await sessions.close("d1", (first as { sessionId: string }).sessionId);
    planQuota.reading = quota(10);
    const second = await open("d1");
    assert.equal(second.status, "opened");
    assert.equal(apiEngine.sessions.length, 1);
  });

  test("an open plan session is not stopped when API sessions spend the budget", async () => {
    const { clock, planEngine, open } = setup({ usage: [apiUsage(10)] });
    await open();
    clock.advance(1 * MINUTE);
    assert.equal(planEngine.last.closed, false);
    assert.deepEqual(planEngine.last.spoken, []);
  });
});

describe("Codex voice preview", () => {
  test("waits for the phone and plays a single fixed sample, without history or project access", async () => {
    const { sessions, planEngine, apiEngine, clock } = setup();
    const result = await sessions.openPreview("d1", "offer", "rose");
    assert.equal(result.status, "opened");
    const { sessionId } = result;
    const preview = planEngine.last;
    assert.equal(preview.request.codexVoice, "rose");
    assert.equal(preview.request.preview, true);
    assert.deepEqual(preview.request.tools, []);
    assert.doesNotMatch(preview.request.instructions, /Joombo/);
    assert.deepEqual(preview.spoken, []);
    assert.equal(await sessions.playPreview("d2", sessionId), "missing");
    assert.equal(await sessions.closePreview("d2", sessionId), false);
    assert.equal((await sessions.openPreview("d1", "other", "")).status, "busy");
    assert.deepEqual(
      await Promise.all([
        sessions.playPreview("d1", sessionId),
        sessions.playPreview("d1", sessionId),
      ]),
      ["played", "played"],
    );
    assert.deepEqual(preview.spoken, ["Bonjour, voici ma voix. Tu veux qu’on commence ?"]);
    preview.emit({ type: "speech", speaker: "assistant", text: "Sample" });
    clock.advance(14_999);
    await settle();
    assert.equal(preview.closed, false);
    clock.advance(1);
    await settle();
    assert.equal(preview.closed, true);
    assert.equal(await sessions.playPreview("d1", sessionId), "missing");
    assert.deepEqual(sessions.transcripts("d1"), []);
    assert.equal(apiEngine.sessions.length, 0);
  });

  test("rejects unavailable voices, low or unreadable quota and engine failure without API fallback", async () => {
    const { sessions, planEngine, apiEngine, planQuota } = setup();
    assert.equal((await sessions.openPreview("d1", "offer", "unknown")).status, "invalid_voice");
    for (const reading of [quota(19), quota(80, true), "unreadable" as const]) {
      planQuota.reading = reading;
      assert.equal((await sessions.openPreview("d1", "offer", "")).status, "unavailable");
    }
    planQuota.reading = quota(20);
    planEngine.failNextOpen = true;
    assert.equal((await sessions.openPreview("d1", "offer", "")).status, "unavailable");
    assert.equal(apiEngine.sessions.length + planEngine.sessions.length, 0);
  });

  test("a conversation takes priority and cannot be displaced by a preview", async () => {
    const { sessions, open, planEngine } = setup();
    const [preview, conversation] = await Promise.all([
      sessions.openPreview("d1", "offer", ""),
      open(),
    ]);
    assert.equal(preview.status, "opened");
    assert.equal(conversation.status, "opened");
    assert.equal(planEngine.sessions[0]?.closed, true);
    assert.equal((await sessions.openPreview("d1", "offer", "")).status, "busy");
    assert.equal(planEngine.last.closed, false);
  });

  test("failed playback, remote closure and shutdown release the preview", async () => {
    const { sessions, planEngine, clock } = setup();
    const preview = await sessions.openPreview("d1", "offer", "");
    assert.equal(preview.status, "opened");
    planEngine.last.speak = async () => {
      throw new Error("failed");
    };
    assert.equal(await sessions.playPreview("d1", preview.sessionId), "failed");
    assert.equal(planEngine.last.closed, true);
    await sessions.openPreview("d1", "offer", "");
    planEngine.last.emit({ type: "closed", reason: "failed" });
    assert.equal((await sessions.openPreview("d1", "offer", "")).status, "opened");
    await sessions.closeAll();
    assert.equal(planEngine.last.closed, true);
    assert.equal(clock.pendingTimers(), 0);
    assert.equal((await sessions.openPreview("d1", "offer", "")).status, "unavailable");
  });
});

test("shutdown while opening a preview closes the late answer", async () => {
  const { planEngine, sessions, clock } = setup();
  let release = () => {};
  planEngine.answerGate = new Promise((resolve) => {
    release = resolve;
  });
  const opening = sessions.openPreview("d1", "offer", "");
  await settle();
  const stopping = sessions.closeAll();
  release();
  await stopping;
  assert.equal((await opening).status, "unavailable");
  assert.equal(planEngine.last.closed, true);
  assert.equal(clock.pendingTimers(), 0);
});

test("the selected local skills path reaches only Codex", async () => {
  const { sessions, apiEngine, planEngine, planQuota } = setup();
  const request = { sdpOffer: "offer", timeZone: null, skillsDirectory: "/private/reviewed" };
  assert.equal((await sessions.open("d1", request)).status, "opened");
  assert.equal(planEngine.last.request.skillsDirectory, request.skillsDirectory);
  planQuota.reading = quota(1);
  assert.equal((await sessions.open("d1", request)).status, "opened");
  assert.ok(!JSON.stringify(apiEngine.last.request).includes(request.skillsDirectory));
});

test("the Codex archive replaces the automatic assistant-only export and keeps phone history", async () => {
  const { sessions, planEngine, registry } = setup();
  const open = planEngine.openSession.bind(planEngine);
  planEngine.openSession = async (request, onEvent) =>
    Object.assign(await open(request, onEvent), { archivesConversation: true });
  const result = await sessions.open("d1", {
    sdpOffer: "offer",
    timeZone: null,
    archiveVoice: true,
  });
  assert.equal(result.status, "opened");
  assert.equal(planEngine.last.request.archiveVoice, true);
  for (const text of ["Ma ques", "tion"]) {
    planEngine.last.emit({ type: "speech", speaker: "user", text });
  }
  planEngine.last.emit({ type: "speech", speaker: "assistant", text: "Bon" });
  planEngine.last.emit({ type: "speech", speaker: "assistant", text: "jour" });
  planEngine.last.emit({ type: "speech", speaker: "user", text: "Merci" });
  await sessions.close("d1", result.sessionId);
  assert.equal(
    registry.transcript("d1", result.sessionId)?.text,
    "Vous · Ma question\n\nAssistant · Bonjour\n\nVous · Merci",
  );
  assert.equal(registry.exportTarget("d1", result.sessionId), null);
});

test("API fallback keeps history without publishing a partial sidecar transcript", async () => {
  const { sessions, planQuota, apiEngine, registry } = setup();
  planQuota.reading = quota(1);
  const result = await sessions.open("d1", {
    sdpOffer: "offer",
    timeZone: null,
    archiveVoice: true,
  });
  assert.equal(result.status, "opened");
  assert.equal(apiEngine.last.request.archiveVoice, undefined);
  apiEngine.last.emit({ type: "speech", speaker: "user", text: "Salut" });
  apiEngine.last.emit({ type: "speech", speaker: "assistant", text: "Bonjour" });
  await sessions.close("d1", result.sessionId);
  assert.equal(
    registry.transcript("d1", result.sessionId)?.text,
    "Vous · Salut\n\nAssistant · Bonjour",
  );
  assert.equal(registry.exportTarget("d1", result.sessionId), null);
});

test("continuous opted-in speech checkpoints within a second and includes the tail on hang-up", async () => {
  const { sessions, planEngine, registry, clock } = setup();
  const result = await sessions.open("d1", {
    sdpOffer: "offer",
    timeZone: null,
    archiveVoice: true,
  });
  assert.equal(result.status, "opened");
  const snapshots: string[] = [];
  const save = registry.checkpointTranscript.bind(registry);
  registry.checkpointTranscript = (device, record) => {
    snapshots.push(record.text);
    save(device, record);
  };
  const call = planEngine.last;
  call.emit({ type: "speech", speaker: "user", text: "Bonjour" });
  clock.advance(999);
  call.emit({ type: "speech", speaker: "assistant", text: "Bearer secretValue" });
  assert.equal(snapshots.length, 0);
  clock.advance(1);
  assert.deepEqual(snapshots, ["Vous · Bonjour\n\nAssistant · Bearer [redacted]"]);
  assert.deepEqual(sessions.transcripts("d1"), []);
  const close = call.close;
  call.close = async () => {
    call.emit({ type: "speech", speaker: "user", text: "Merci" });
    await close();
  };
  await sessions.close("d1", result.sessionId);
  clock.advance(1000);
  assert.equal(snapshots.length, 1);
  assert.match(registry.transcript("d1", result.sessionId)?.text ?? "", /Merci$/);
  assert.equal(registry.transcript("d1", result.sessionId)?.status, undefined);
  await sessions.closeAll();
  assert.equal(clock.pendingTimers(), 0);
});

test("engine failure and forced shutdown retain both speakers as incomplete even before the first tick", async () => {
  for (const forced of [true, false]) {
    const { sessions, planEngine, registry } = setup();
    const result = await sessions.open("d1", {
      sdpOffer: "offer",
      timeZone: null,
      archiveVoice: true,
    });
    assert.equal(result.status, "opened");
    planEngine.last.emit({ type: "speech", speaker: "user", text: "Question" });
    planEngine.last.emit({ type: "speech", speaker: "assistant", text: "Réponse" });
    if (forced) await sessions.closeAll();
    else planEngine.last.emit({ type: "closed", reason: "failed" });
    assert.equal(sessions.transcripts("d1")[0]?.status, "incomplete");
    const detail = sessions.transcript("d1", result.sessionId);
    assert.equal(detail?.status, "incomplete");
    assert.equal(detail?.truncated, false);
    assert.equal(detail?.text, "Vous · Question\n\nAssistant · Réponse");
    const snapshot = "Vous · Question\n\nAssistant · Réponse complète\n\nVous · Merci";
    assert.equal(sessions.syncTranscript("d1", result.sessionId, snapshot), "saved");
    assert.deepEqual(sessions.transcript("d1", result.sessionId), { ...detail, text: snapshot });
    assert.equal(registry.nextExport(), null);
    await sessions.closeAll();
  }
});

test("legacy calls never checkpoint and failed checkpoint writes do not end a call", async () => {
  const { sessions, clock, registry, planEngine, logs, open } = setup();
  let writes = 0;
  registry.checkpointTranscript = () => {
    writes++;
    throw new Error("private diagnostic");
  };
  await open();
  planEngine.last.emit({ type: "speech", speaker: "assistant", text: "reply" });
  clock.advance(1000);
  assert.equal(writes, 0);
  const result = await sessions.open("d1", {
    sdpOffer: "offer",
    timeZone: null,
    archiveVoice: true,
  });
  assert.equal(result.status, "opened");
  planEngine.last.emit({ type: "speech", speaker: "user", text: "Bonjour" });
  clock.advance(1000);
  assert.equal(writes, 1);
  await sessions.close("d1", result.sessionId);
  assert.equal(sessions.transcript("d1", result.sessionId)?.text, "Vous · Bonjour");
  assert.doesNotMatch(logs.join(" "), /private diagnostic|Bonjour/);
  await sessions.closeAll();
});

test("recovery waits for T3 and Codex without blocking an active call", async () => {
  let connected = true;
  const { sessions, open, planQuota } = setup({ connected: () => connected });
  const result = await open();
  assert.equal(result.status, "opened");
  let ready = false;
  Object.assign(planQuota, { readyForRecovery: () => ready });
  assert.equal(sessions.sessionState("d1", result.sessionId), "active");
  assert.equal(sessions.sessionState("d1", "previous"), "restarting");
  connected = false;
  ready = true;
  assert.equal(sessions.sessionState("d1", "previous"), "restarting");
  connected = true;
  assert.equal(sessions.sessionState("d1", "previous"), "inactive");
});
