// TaskRegistry adapter: a SQLite file next to the config (`tasks.sqlite`), through Node's
// built-in `node:sqlite` driver.
//
// Like the config files, the database is private: mode 600 in a directory of mode 700. A
// file or directory that other users can open is refused.

import { chmodSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ConfigError } from "../../ports/configStore.ts";
import type { TaskSummary } from "../../ports/summarizer.ts";
import type {
  AssistantTranscript,
  ExportTarget,
  FollowedTask,
  TaskRegistry,
  UsageRecord,
} from "../../ports/taskRegistry.ts";
import type { VoiceBilling } from "../../ports/voiceEngine.ts";

export const TASK_REGISTRY_FILE = "tasks.sqlite";

/** Each step brings the schema from the version before it (`PRAGMA user_version`) to its own. */
const MIGRATIONS = [
  `CREATE TABLE followed_tasks (
     thread_id TEXT PRIMARY KEY,
     project_id TEXT NOT NULL,
     spoken_name TEXT NOT NULL UNIQUE,
     origin TEXT NOT NULL CHECK (origin IN ('voice', 'followed')),
     last_announced_state TEXT,
     last_event_key TEXT,
     cursor INTEGER,
     followed_at TEXT NOT NULL
   )`,
  `CREATE TABLE task_summaries (
     thread_id TEXT NOT NULL,
     event_key TEXT NOT NULL,
     short TEXT NOT NULL,
     long TEXT NOT NULL,
     PRIMARY KEY (thread_id, event_key)
   )`,
  `CREATE TABLE usage_records (
     session_id TEXT PRIMARY KEY,
     engine TEXT NOT NULL,
     day TEXT NOT NULL,
     started_at TEXT NOT NULL,
     minutes REAL NOT NULL,
     estimated_cost_usd REAL NOT NULL
   );
   CREATE INDEX usage_records_by_day ON usage_records (day)`,
  // Nothing reads the long summary since summarize_thread replaced get_task_details (#39).
  "ALTER TABLE task_summaries DROP COLUMN long",
  // Minutes on a ChatGPT plan cost no money (#56); the records before were all in dollars.
  `ALTER TABLE usage_records ADD COLUMN billing TEXT NOT NULL DEFAULT 'usd'
     CHECK (billing IN ('usd', 'plan_quota'))`,
  `CREATE TABLE assistant_transcripts (
     id TEXT PRIMARY KEY,
     device_id TEXT NOT NULL,
     started_at TEXT NOT NULL,
     truncated INTEGER NOT NULL,
     text TEXT NOT NULL
   );
   CREATE INDEX transcripts_by_device ON assistant_transcripts (device_id, started_at);
   CREATE INDEX transcripts_by_date ON assistant_transcripts (started_at);
   CREATE TRIGGER limit_transcripts AFTER INSERT ON assistant_transcripts
   BEGIN
     DELETE FROM assistant_transcripts WHERE rowid IN (
       SELECT rowid FROM assistant_transcripts WHERE device_id = NEW.device_id
       ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET 100
     );
   END`,
  // One insert queues the export. Retention and deletion discard it with its transcript.
  `ALTER TABLE assistant_transcripts ADD COLUMN export_name TEXT;
   ALTER TABLE assistant_transcripts ADD COLUMN export_key TEXT;
   ALTER TABLE assistant_transcripts ADD COLUMN export_due INTEGER;
   ALTER TABLE assistant_transcripts ADD COLUMN export_attempts INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX exports_due ON assistant_transcripts(export_due) WHERE export_due IS NOT NULL`,
  "ALTER TABLE assistant_transcripts ADD COLUMN both_speakers INTEGER NOT NULL DEFAULT 0",
  `ALTER TABLE assistant_transcripts ADD COLUMN incomplete INTEGER NOT NULL DEFAULT 0;
   CREATE TABLE transcript_checkpoints (
     id TEXT PRIMARY KEY,
     device_id TEXT NOT NULL,
     started_at TEXT NOT NULL,
     truncated INTEGER NOT NULL,
     text TEXT NOT NULL
   );
   CREATE TRIGGER clear_transcript_checkpoint AFTER INSERT ON assistant_transcripts
   BEGIN
     DELETE FROM transcript_checkpoints WHERE id = NEW.id AND device_id = NEW.device_id;
   END`,
];

interface Row {
  thread_id: string;
  project_id: string;
  spoken_name: string;
  origin: "voice" | "followed";
  last_announced_state: string | null;
  last_event_key: string | null;
  cursor: number | null;
  followed_at: string;
}

interface UsageRow {
  session_id: string;
  engine: string;
  billing: VoiceBilling;
  day: string;
  started_at: string;
  minutes: number;
  estimated_cost_usd: number;
}

export class SqliteTaskRegistry implements TaskRegistry {
  private readonly db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Opens the database at `path`, creating it (mode 600) when it does not exist. */
  static open(path: string): SqliteTaskRegistry {
    assertPrivate(dirname(path), "directory");
    if (modeOf(path) === null) {
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      chmodSync(path, 0o600);
    }
    assertPrivate(path, "file");
    const db = new DatabaseSync(path);
    migrate(db);
    return new SqliteTaskRegistry(db);
  }

  followedTasks(): FollowedTask[] {
    const rows = this.db
      .prepare("SELECT * FROM followed_tasks ORDER BY followed_at, rowid")
      .all() as unknown as Row[];
    return rows.map((row) => ({
      threadId: row.thread_id,
      projectId: row.project_id,
      spokenName: row.spoken_name,
      origin: row.origin,
      lastAnnouncedState: row.last_announced_state,
      lastEventKey: row.last_event_key,
      cursor: row.cursor,
      followedAt: row.followed_at,
    }));
  }

  follow(task: FollowedTask): void {
    this.db
      .prepare(
        `INSERT INTO followed_tasks (thread_id, project_id, spoken_name, origin,
           last_announced_state, last_event_key, cursor, followed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        task.threadId,
        task.projectId,
        task.spokenName,
        task.origin,
        task.lastAnnouncedState,
        task.lastEventKey,
        task.cursor,
        task.followedAt,
      );
  }

  unfollow(threadId: string): boolean {
    this.db.prepare("DELETE FROM task_summaries WHERE thread_id = ?").run(threadId);
    const result = this.db.prepare("DELETE FROM followed_tasks WHERE thread_id = ?").run(threadId);
    return Number(result.changes) > 0;
  }

  markAnnounced(threadId: string, state: string, eventKey: string): void {
    this.db
      .prepare(
        "UPDATE followed_tasks SET last_announced_state = ?, last_event_key = ? WHERE thread_id = ?",
      )
      .run(state, eventKey, threadId);
  }

  saveSummary(threadId: string, eventKey: string, summary: TaskSummary): void {
    this.db
      .prepare(
        `INSERT INTO task_summaries (thread_id, event_key, short) VALUES (?, ?, ?)
         ON CONFLICT (thread_id, event_key) DO UPDATE
         SET short = excluded.short`,
      )
      .run(threadId, eventKey, summary.short);
  }

  summaryOf(threadId: string, eventKey: string): TaskSummary | null {
    const row = this.db
      .prepare("SELECT short FROM task_summaries WHERE thread_id = ? AND event_key = ?")
      .get(threadId, eventKey) as { short: string } | undefined;
    return row === undefined ? null : { short: row.short };
  }

  saveUsage(record: UsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO usage_records
           (session_id, engine, billing, day, started_at, minutes, estimated_cost_usd)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE
         SET minutes = excluded.minutes, estimated_cost_usd = excluded.estimated_cost_usd`,
      )
      .run(
        record.sessionId,
        record.engine,
        record.billing,
        record.day,
        record.startedAt,
        record.minutes,
        record.estimatedCostUsd,
      );
  }

  usageOn(day: string): UsageRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM usage_records WHERE day = ? ORDER BY started_at, rowid")
      .all(day) as unknown as UsageRow[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      engine: row.engine,
      billing: row.billing,
      day: row.day,
      startedAt: row.started_at,
      minutes: row.minutes,
      estimatedCostUsd: row.estimated_cost_usd,
    }));
  }

  checkpointTranscript(deviceId: string, transcript: AssistantTranscript) {
    if (!transcript.bothSpeakers) throw new Error("Only two-speaker history can be checkpointed");
    this.db
      .prepare(`INSERT INTO transcript_checkpoints (device_id, id, started_at, truncated, text)
      SELECT ?, ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM assistant_transcripts WHERE id = ?)
      ON CONFLICT(id) DO UPDATE SET text = excluded.text, truncated = excluded.truncated
      WHERE device_id = excluded.device_id AND started_at = excluded.started_at`)
      .run(
        deviceId,
        transcript.id,
        transcript.startedAt,
        Number(transcript.truncated),
        transcript.text,
        transcript.id,
      );
  }

  recoverTranscripts() {
    this.transaction(() => {
      this.db.exec(`INSERT INTO assistant_transcripts (device_id, id, started_at, truncated, text, both_speakers, incomplete)
        SELECT device_id, id, started_at, truncated, text, 1, 1 FROM transcript_checkpoints
        WHERE true ORDER BY started_at, rowid ON CONFLICT(id) DO NOTHING;
        DELETE FROM transcript_checkpoints`);
    });
  }

  saveTranscript(deviceId: string, transcript: AssistantTranscript, target?: ExportTarget) {
    if (transcript.status === "incomplete" && target)
      throw new Error("Cannot export incomplete history");
    if (transcript.bothSpeakers && target) throw new Error("Cannot export two-speaker history");
    this.db
      .prepare(`INSERT INTO assistant_transcripts (device_id, id, started_at, truncated, text, both_speakers, incomplete, export_name, export_key, export_due)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .run(
        deviceId,
        transcript.id,
        transcript.startedAt,
        Number(transcript.truncated),
        transcript.text,
        Number(!!transcript.bothSpeakers),
        Number(transcript.status === "incomplete"),
        target?.name ?? null,
        target?.key ?? null,
        target ? 0 : null,
      );
  }

  nextExport() {
    const row = this.db
      .prepare(`SELECT id, device_id, export_name, export_key, export_due, export_attempts
      FROM assistant_transcripts WHERE export_due IS NOT NULL ORDER BY export_due,rowid LIMIT 1`)
      .get();
    if (!row) return null;
    return {
      id: String(row.id),
      deviceId: String(row.device_id),
      target: { name: String(row.export_name), key: String(row.export_key) },
      due: Number(row.export_due),
      attempts: Number(row.export_attempts),
    };
  }

  exportTarget(deviceId: string, id: string) {
    const row = this.db
      .prepare(
        `SELECT export_name,export_key FROM assistant_transcripts WHERE device_id=? AND id=? AND export_name IS NOT NULL`,
      )
      .get(deviceId, id);
    return row ? { name: String(row.export_name), key: String(row.export_key) } : null;
  }

  finishExport(id: string, retryAt: number | null) {
    this.db
      .prepare(
        `UPDATE assistant_transcripts SET export_due=?,export_attempts=export_attempts+1 WHERE id=? AND export_due IS NOT NULL`,
      )
      .run(retryAt, id);
  }

  transcripts(deviceId: string) {
    const rows = this.db
      .prepare(`SELECT id, started_at AS startedAt, truncated, incomplete FROM assistant_transcripts
      WHERE device_id = ? ORDER BY started_at DESC, rowid DESC`)
      .all(deviceId);
    return rows.map((row) => ({
      id: String(row.id),
      startedAt: String(row.startedAt),
      truncated: Boolean(row.truncated),
      ...(Boolean(row.incomplete) && { status: "incomplete" as const }),
    }));
  }

  transcript(deviceId: string, id: string) {
    const row = this.db
      .prepare(`SELECT started_at, truncated, text, both_speakers, incomplete FROM assistant_transcripts
      WHERE device_id = ? AND id = ?`)
      .get(deviceId, id);
    return row === undefined
      ? null
      : {
          id,
          startedAt: String(row.started_at),
          truncated: Boolean(row.truncated),
          ...(Boolean(row.incomplete) && { status: "incomplete" as const }),
          text: String(row.text),
          ...(Boolean(row.both_speakers) && { bothSpeakers: true as const }),
        };
  }

  extendTranscript(deviceId: string, id: string, expected: string, text: string) {
    return (
      this.db
        .prepare(`UPDATE assistant_transcripts SET text = ?
      WHERE device_id = ? AND id = ? AND text = ? AND both_speakers = 1
        AND truncated = 0 AND export_name IS NULL`)
        .run(text, deviceId, id, expected).changes === 1
    );
  }

  deleteTranscript(deviceId: string, id: string) {
    return this.transaction(() => {
      this.db
        .prepare("DELETE FROM transcript_checkpoints WHERE device_id = ? AND id = ?")
        .run(deviceId, id);
      return (
        this.db
          .prepare("DELETE FROM assistant_transcripts WHERE device_id = ? AND id = ?")
          .run(deviceId, id).changes > 0
      );
    });
  }

  purgeTranscripts(cutoff: string) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM transcript_checkpoints WHERE started_at <= ?").run(cutoff);
      this.db.prepare("DELETE FROM assistant_transcripts WHERE started_at <= ?").run(cutoff);
    });
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }
}

function migrate(db: DatabaseSync) {
  const { user_version: version } = db.prepare("PRAGMA user_version").get() as {
    user_version: number;
  };
  for (const [index, statement] of MIGRATIONS.entries()) {
    if (index < version) continue;
    db.exec("BEGIN");
    db.exec(statement);
    db.exec(`PRAGMA user_version = ${index + 1}`);
    db.exec("COMMIT");
  }
}

function assertPrivate(path: string, kind: "file" | "directory") {
  const mode = modeOf(path);
  if (mode === null) throw new ConfigError(`${path} does not exist.`);
  if ((mode & 0o077) !== 0) {
    const fix = kind === "file" ? "chmod 600" : "chmod 700";
    throw new ConfigError(`${path} can be opened by other users; run "${fix} ${path}".`);
  }
}

function modeOf(path: string): number | null {
  try {
    return statSync(path).mode;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
