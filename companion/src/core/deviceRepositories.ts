import type { ConfigStore } from "../ports/configStore.ts";
import type { DirectoryCatalog } from "../ports/repositories.ts";
import type { ExportTarget } from "../ports/taskRegistry.ts";
import type { TranscriptArchive } from "../ports/transcriptArchive.ts";
import { sha256 } from "./secrets.ts";

interface RepositoryOptions {
  store: ConfigStore;
  /** Sidecar policy overrides by device ID. An empty map preserves existing archival consent. */
  sidecar?: ReadonlyMap<string, string>;
  skills: DirectoryCatalog;
  brains?: DirectoryCatalog;
  archive(directory: string): TranscriptArchive;
  legacy?: TranscriptArchive;
}

export function isRepositoryName(name: unknown): name is string {
  return (
    typeof name === "string" &&
    /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,100}$/.test(name)
  );
}

const empty = { skills: "", brain: "" };

/** Resolve the two choices independently. Only names are persisted or sent to the phone. */
export class DeviceRepositories {
  private readonly options: RepositoryOptions;

  constructor(options: RepositoryOptions) {
    this.options = options;
  }

  get managedByServer() {
    return this.options.sidecar !== undefined;
  }

  private async selection(id: string) {
    const device = (await this.options.store.loadDevices()).find(
      (d) => d.id === id && d.revokedAt === null,
    );
    if (!device) return null;
    const previous = device.repositories ?? empty;
    const selected = this.options.sidecar
      ? { skills: "", brain: this.options.sidecar.get(id) ?? previous.brain }
      : previous;
    if (
      (selected.skills !== "" && !isRepositoryName(selected.skills)) ||
      (selected.brain !== "" && !isRepositoryName(selected.brain))
    )
      return null;
    return selected;
  }

  async read(id: string) {
    const selected = await this.selection(id);
    if (!selected) return null;
    const { skills, brain } = selected;
    return {
      skills,
      brain,
      availableSkills: this.options.skills.names(),
      availableBrains: this.options.brains?.names() ?? [],
    };
  }

  async save(id: string, value: unknown) {
    if (this.managedByServer) return false;
    if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return false;
    const { skills, brain } = value as Record<string, unknown>;
    const available = await this.read(id);
    if (!available || typeof skills !== "string" || typeof brain !== "string") return false;
    if (
      skills &&
      (!available.availableSkills.includes(skills) ||
        !(await this.options.skills.directory(skills)))
    )
      return false;
    if (
      brain &&
      (!available.availableBrains.includes(brain) || !(await this.options.brains?.directory(brain)))
    )
      return false;
    const devices = await this.options.store.updateDevices((devices) =>
      devices.map((device) => {
        if (device.id !== id || device.revokedAt !== null) return device;
        const updated = { ...device };
        if (!skills && !brain) delete updated.repositories;
        else updated.repositories = { skills, brain };
        return updated;
      }),
    );
    return devices.some((device) => device.id === id && device.revokedAt === null);
  }

  private target(name: string): ExportTarget | undefined {
    const path = this.options.brains?.configuredPath(name);
    return path ? { name, key: sha256(path) } : undefined;
  }

  async forSession(id: string) {
    const selected = await this.selection(id);
    if (!selected) return null;
    if (this.managedByServer) {
      return { archiveVoice: !!this.target(selected.brain) };
    }
    const skillsDirectory = selected.skills
      ? await this.options.skills.directory(selected.skills)
      : undefined;
    if (skillsDirectory === null) return null;
    return { skillsDirectory, exportTarget: this.target(selected.brain) };
  }

  async destination(target: ExportTarget) {
    if (this.managedByServer || this.target(target.name)?.key !== target.key) return undefined;
    const directory = await this.options.brains?.directory(target.name);
    return directory ? this.options.archive(directory) : undefined;
  }

  async archive(id: string, bound?: ExportTarget | null) {
    if (this.managedByServer) return undefined;
    const selected = await this.selection(id);
    if (!selected) return undefined;
    if (bound) return selected.brain === bound.name ? this.destination(bound) : undefined;
    if (selected.brain === "")
      return this.options.brains === undefined ? this.options.legacy : undefined;
    const target = this.target(selected.brain);
    return target ? this.destination(target) : undefined;
  }
}
