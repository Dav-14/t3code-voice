import { createPreview } from "./preview.js";

const element = (id) => document.getElementById(id);
const dateFormat = new Intl.DateTimeFormat("fr", {
  dateStyle: "medium",
  timeStyle: "short",
});

function dateLabel(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? "Date inconnue"
    : dateFormat.format(date);
}

function node(tag, text, className) {
  const result = document.createElement(tag);
  if (text) result.textContent = text;
  if (className) result.className = className;
  return result;
}

const stateLabels = new Map([
  ["running", "En cours"],
  ["waiting_for_input", "Attend ta réponse"],
  ["waiting_for_approval", "Demande une autorisation"],
  ["completed", "Terminée"],
  ["failed", "Échouée"],
]);
const waiting = (item) =>
  ["waiting_for_input", "waiting_for_approval"].includes(item.state);

export function createPanels(voice, { setName, canPreview }) {
  const history = element("history-dialog");
  const historyStatus = element("history-status");
  const list = element("history-list");
  const detail = element("history-detail");
  const historyText = element("history-text");
  const back = element("history-list-button");
  const archive = element("export-transcript");
  const remove = element("delete-transcript");
  const settings = element("settings-dialog");
  const form = element("settings-form");
  const fieldset = form.querySelector("fieldset");
  const settingsStatus = element("settings-status");
  const previewButton = element("preview-voice");
  const preview = createPreview(voice, (playing, message) => {
    previewButton.textContent = playing
      ? "Arrêter l’aperçu"
      : "Écouter la voix";
    previewButton.setAttribute("aria-pressed", String(playing));
    settingsStatus.textContent = message;
  });
  let version = 0;
  let historyVersion = 0;
  let settingsVersion = 0;
  let selected;
  let catalogue;
  let activityLoading = false;

  async function refresh() {
    if (activityLoading) return;
    activityLoading = true;
    const generation = version;
    const status = element("activity-status");
    const lists = element("activity-lists");
    const button = element("refresh-activity");
    button.disabled = true;
    status.textContent = "Chargement de l’activité…";
    try {
      const result = await voice.activity();
      if (generation !== version) return;
      const groups = [
        ["À traiter", result.running.filter(waiting)],
        ["En cours", result.running.filter((item) => !waiting(item))],
        ["Terminées · 24 dernières heures", result.finished],
      ];
      const sections = groups
        .filter(([, items]) => items.length)
        .map(([title, items]) => {
          const section = node("section");
          const rows = node("ul", "", "rows");
          for (const item of items) {
            const row = node("li");
            row.append(
              node("strong", item.title),
              node(
                "span",
                [
                  item.project,
                  stateLabels.get(item.state) ?? item.state,
                  dateLabel(item.updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · "),
              ),
            );
            rows.append(row);
          }
          section.append(node("h3", title), rows);
          return section;
        });
      setName(result.assistantName);
      lists.replaceChildren(...sections);
      status.textContent = sections.length
        ? ""
        : "Aucune conversation récente.";
    } catch (error) {
      if (generation === version) {
        lists.replaceChildren();
        status.textContent = error.message;
      }
    } finally {
      if (generation === version) {
        button.disabled = false;
        activityLoading = false;
      }
    }
  }

  async function loadHistory() {
    const generation = ++historyVersion;
    selected = undefined;
    list.replaceChildren();
    historyText.textContent = "";
    list.hidden = false;
    detail.hidden = true;
    back.hidden = true;
    historyStatus.textContent = "Chargement de l’historique…";
    try {
      const { transcripts } = await voice.history();
      if (generation !== historyVersion || !history.open) return;
      for (const entry of transcripts) {
        const row = node("li");
        const button = node(
          "button",
          dateLabel(entry.startedAt) + (entry.truncated ? " · Partielle" : ""),
          "secondary",
        );
        button.addEventListener("click", () => void openEntry(entry));
        row.append(button);
        list.append(row);
      }
      historyStatus.textContent = transcripts.length
        ? ""
        : "Aucune transcription enregistrée.";
    } catch (error) {
      if (generation === historyVersion)
        historyStatus.textContent = error.message;
    }
  }

  async function openEntry(entry) {
    const generation = ++historyVersion;
    list.hidden = true;
    back.hidden = false;
    back.focus();
    historyStatus.textContent = "Chargement de la transcription…";
    try {
      const result = await voice.transcript(entry.id);
      if (generation !== historyVersion || !history.open) return;
      selected = result;
      historyText.textContent = result.text;
      archive.hidden = result.exportAvailable !== true;
      archive.disabled = false;
      remove.disabled = false;
      detail.hidden = false;
      historyStatus.textContent = entry.truncated
        ? "Transcription partielle."
        : "";
    } catch (error) {
      if (generation === historyVersion)
        historyStatus.textContent = error.message;
    }
  }

  async function changeHistory(exporting) {
    if (!selected || remove.disabled) return;
    const prompt = exporting
      ? "Archiver une copie privée pour le Brain ? Elle sera conservée même après suppression de l’historique."
      : "Supprimer cette transcription de l’historique ?";
    if (!window.confirm(prompt)) return;
    const generation = historyVersion;
    const { id } = selected;
    archive.disabled = true;
    remove.disabled = true;
    try {
      if (exporting) await voice.exportTranscript(id);
      else await voice.deleteTranscript(id);
      if (generation !== historyVersion || !history.open) return;
      if (exporting) {
        archive.hidden = true;
        historyStatus.textContent = "Copie privée archivée.";
      } else {
        await loadHistory();
      }
    } catch (error) {
      if (generation === historyVersion)
        historyStatus.textContent = error.message;
    } finally {
      if (generation === historyVersion) {
        archive.disabled = false;
        remove.disabled = false;
      }
    }
  }

  function options(field, values, current) {
    const select = form.elements[field];
    select.replaceChildren();
    for (const value of new Set([...values, current])) {
      const option = node("option", value || "Par défaut");
      option.value = value;
      select.append(option);
    }
    select.value = current;
  }

  function efforts(current) {
    const model = form.elements.codexModel.value;
    const available =
      catalogue.models.find((item) => item.model === model)?.efforts ?? [];
    options(
      "codexReasoningEffort",
      available,
      current ?? available[0] ?? catalogue.defaults.codexReasoningEffort,
    );
  }

  function showSettings(values) {
    form.elements.assistantName.value = values.assistantName ?? "";
    form.elements.verbosity.value = values.verbosity;
    form.elements.instructions.value = values.instructions;
    options("codexVoice", ["", ...catalogue.voices], values.codexVoice ?? "");
    options(
      "codexModel",
      catalogue.models
        .filter((model) => model.efforts.length)
        .map((model) => model.model),
      values.codexModel,
    );
    efforts(values.codexReasoningEffort);
  }

  async function openSettings() {
    const generation = ++settingsVersion;
    settings.showModal();
    form.hidden = true;
    settingsStatus.textContent = "Chargement des réglages…";
    try {
      const result = await voice.settings();
      if (generation !== settingsVersion || !settings.open) return;
      catalogue = result;
      showSettings(catalogue.settings);
      form.hidden = false;
      fieldset.disabled = false;
      previewButton.disabled = !canPreview();
      settingsStatus.textContent =
        "Les changements s’appliquent au prochain appel.";
    } catch (error) {
      if (generation === settingsVersion)
        settingsStatus.textContent = error.message;
    }
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const draft = Object.fromEntries(new FormData(form));
    draft.assistantName = draft.assistantName.trim();
    if (
      draft.assistantName &&
      !/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ’'._-]*$/u.test(draft.assistantName)
    ) {
      settingsStatus.textContent =
        "Le nom doit commencer par une lettre ou un chiffre.";
      return;
    }
    const generation = settingsVersion;
    const connection = version;
    fieldset.disabled = true;
    try {
      await preview.stop();
      if (generation !== settingsVersion || !settings.open) return;
      await voice.saveSettings(draft);
      if (connection === version) setName(draft.assistantName);
      if (generation === settingsVersion)
        settingsStatus.textContent =
          "Réglages enregistrés pour le prochain appel.";
    } catch (error) {
      if (generation === settingsVersion)
        settingsStatus.textContent = error.message;
    } finally {
      if (generation === settingsVersion) fieldset.disabled = false;
    }
  });

  element("refresh-activity").addEventListener("click", () => void refresh());
  element("open-history").addEventListener("click", () => {
    history.showModal();
    void loadHistory();
  });
  back.addEventListener("click", () => void loadHistory());
  archive.addEventListener("click", () => void changeHistory(true));
  remove.addEventListener("click", () => void changeHistory(false));
  history.addEventListener("close", () => {
    if (history.open) return;
    historyVersion++;
    selected = undefined;
    historyText.textContent = "";
    list.replaceChildren();
  });
  element("open-settings").addEventListener("click", () => void openSettings());
  element("reset-settings").addEventListener("click", () => {
    if (
      form.elements.codexVoice.value !== (catalogue.defaults.codexVoice ?? "")
    )
      void preview.stop();
    showSettings(catalogue.defaults);
  });
  form.elements.codexVoice.addEventListener(
    "change",
    () => void preview.stop(),
  );
  form.elements.codexModel.addEventListener("change", () => {
    const current = form.elements.codexReasoningEffort.value;
    const model = catalogue.models.find(
      (item) => item.model === form.elements.codexModel.value,
    );
    efforts(model?.efforts.includes(current) ? current : undefined);
  });
  previewButton.addEventListener("click", () => {
    if (previewButton.getAttribute("aria-pressed") === "true")
      void preview.stop();
    else if (canPreview()) void preview.start(form.elements.codexVoice.value);
  });
  settings.addEventListener("close", () => {
    if (settings.open) return;
    settingsVersion++;
    void preview.stop();
    form.reset();
    catalogue = undefined;
  });

  return {
    refresh,
    stopPreview: preview.stop,
    callChanged() {
      previewButton.disabled = !canPreview();
    },
    clear() {
      version++;
      activityLoading = false;
      element("activity-lists").replaceChildren();
      element("activity-status").textContent = "";
    },
  };
}
