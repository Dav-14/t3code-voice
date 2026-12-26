import type { Clock } from "../ports/clock.ts";
import type { AssistantTranscript, ExportJob, TaskRegistry } from "../ports/taskRegistry.ts";
import type { DeviceRepositories } from "./deviceRepositories.ts";

interface DeliveryOptions {
  registry: TaskRegistry;
  repositories: DeviceRepositories;
  clock: Clock;
  isRevoked(deviceId: string): Promise<boolean>;
  read(deviceId: string, id: string): AssistantTranscript | null;
  log(line: string): void;
}

const MINUTE = 60_000;

/** One worker drains durable jobs. A retry or restart republishes the same immutable bytes. */
export class TranscriptOutbox {
  private readonly options: DeliveryOptions;
  private running?: Promise<void>;
  private cancel?: () => void;
  private stopping = false;
  private requested = false;

  constructor(options: DeliveryOptions) {
    this.options = options;
  }

  wake() {
    if (this.stopping) return;
    this.cancel?.();
    this.cancel = undefined;
    this.requested = true;
    if (this.running) return;
    this.running = this.drain()
      .catch(() => {
        this.options.log(
          "t3-voice: cannot read or update pending transcript exports. Retrying in a minute.",
        );
        this.schedule(MINUTE);
      })
      .finally(() => {
        this.running = undefined;
        if (this.requested) this.wake();
      });
  }

  async stop() {
    this.stopping = true;
    this.cancel?.();
    await this.running;
  }

  private schedule(delay: number) {
    if (!this.stopping) this.cancel = this.options.clock.schedule(delay, () => this.wake());
  }

  private async drain() {
    const { registry, clock, log } = this.options;
    while (!this.stopping) {
      this.requested = false;
      const job = registry.nextExport();
      if (!job) return;
      if (job.due > clock.now()) {
        this.schedule(job.due - clock.now());
        return;
      }
      let retryAt: number | null = null;
      try {
        await this.deliver(job);
      } catch {
        const delay = [1, 5, 30][job.attempts] ?? 60;
        retryAt = clock.now() + delay * MINUTE;
        log(
          `t3-voice: transcript export unavailable. Check the Brain directory and permissions. Retrying in ${delay} min.`,
        );
      }
      registry.finishExport(job.id, retryAt);
    }
  }

  private async deliver({ deviceId, id, target }: ExportJob) {
    const { isRevoked, read, repositories, log } = this.options;
    const transcript = read(deviceId, id);
    if (!transcript || (await isRevoked(deviceId))) return;
    const destination = await repositories.destination(target);
    if (!destination) throw new Error("Missing export destination.");
    const result = await destination.save(
      transcript,
      async () => !(await isRevoked(deviceId)) && read(deviceId, id) !== null,
    );
    if (result === "conflict")
      log("t3-voice: conflicting transcript archive entry. The existing file was preserved.");
  }
}
