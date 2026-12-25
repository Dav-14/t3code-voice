import type { VoiceModel, VoiceSettings } from "../ports/apiServer.ts";
import type { ConfigStore } from "../ports/configStore.ts";

const INSTRUCTIONS =
  "Donne le résultat sans préambule ni explication non demandée. Laisse-moi finir, même si j’hésite. Si je reprends la parole, arrête de parler et écoute.";

function valid(value: unknown): value is VoiceSettings {
  if (!value || typeof value !== "object") return false;
  const s = value as VoiceSettings;
  return (
    Object.keys(s).length === (Object.hasOwn(s, "assistantName") ? 6 : 5) &&
    (s.assistantName === undefined ||
      (typeof s.assistantName === "string" &&
        s.assistantName.length <= 32 &&
        (s.assistantName === "" ||
          /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ’'._-]*$/u.test(s.assistantName)))) &&
    ["minimal", "concise", "detailed"].includes(s.verbosity) &&
    typeof s.instructions === "string" &&
    s.instructions.length <= 1200 &&
    typeof s.codexModel === "string" &&
    typeof s.codexReasoningEffort === "string" &&
    typeof s.codexVoice === "string"
  );
}

function sameReasoning(a: VoiceSettings, b: VoiceSettings) {
  return a.codexModel === b.codexModel && a.codexReasoningEffort === b.codexReasoningEffort;
}

export class VoicePreferences {
  private readonly store: ConfigStore;
  private readonly defaults: VoiceSettings;
  private readonly models: () => Promise<VoiceModel[]>;
  private readonly voices: () => Promise<string[]>;

  constructor(
    store: ConfigStore,
    config: Pick<VoiceSettings, "codexModel" | "codexReasoningEffort">,
    models: () => Promise<VoiceModel[]>,
    voices: () => Promise<string[]>,
  ) {
    this.store = store;
    this.defaults = {
      assistantName: "",
      verbosity: "minimal",
      instructions: INSTRUCTIONS,
      codexModel: config.codexModel,
      codexReasoningEffort: config.codexReasoningEffort,
      codexVoice: "",
    };
    this.models = () => models().catch(() => []);
    this.voices = () => voices().catch(() => []);
  }

  async current(id: string) {
    const device = (await this.store.loadDevices()).find(
      (d) => d.id === id && d.revokedAt === null,
    );
    if (!device) return null;
    const saved = device.voiceSettings;
    return valid(saved) ? saved : this.defaults;
  }

  async read(id: string) {
    const settings = await this.current(id);
    if (!settings) return null;
    const [models, voices] = await Promise.all([this.models(), this.voices()]);
    return { settings, defaults: this.defaults, models, voices };
  }

  async save(id: string, value: unknown) {
    if (!valid(value)) return false;
    const current = await this.current(id);
    if (!current) return false;
    // Keep prompt edits and a reset available even when Codex cannot list choices.
    if (!sameReasoning(value, current) && !sameReasoning(value, this.defaults)) {
      const supported = (await this.models()).some(
        (m) => m.model === value.codexModel && m.efforts.includes(value.codexReasoningEffort),
      );
      if (!supported) return false;
    }
    if (
      value.codexVoice &&
      value.codexVoice !== current.codexVoice &&
      !(await this.voices()).includes(value.codexVoice)
    )
      return false;
    const assistantName = value.assistantName?.trim() ?? current.assistantName ?? "";
    const reset =
      assistantName === "" &&
      sameReasoning(value, this.defaults) &&
      value.codexVoice === "" &&
      value.verbosity === this.defaults.verbosity &&
      value.instructions === this.defaults.instructions;
    const devices = await this.store.updateDevices((devices) =>
      devices.map((device) => {
        if (device.id !== id || device.revokedAt !== null) return device;
        const updated = { ...device };
        if (reset) delete updated.voiceSettings;
        else
          updated.voiceSettings =
            assistantName || value.assistantName !== undefined
              ? { ...value, assistantName }
              : value;
        return updated;
      }),
    );
    return devices.some((d) => d.id === id && d.revokedAt === null);
  }
}
