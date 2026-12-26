import { createCall } from "./call.js";
import { createPanels } from "./panels.js";

const voice = window.voice;
const pairing = document.querySelector("#pairing");
const conversation = document.querySelector("#conversation");
const server = document.querySelector("#server");
const form = document.querySelector("#pair-form");
const link = document.querySelector("#pair-link");
const file = document.querySelector("#qr-file");
const forget = document.querySelector("#forget");
const feedback = document.querySelector("#feedback");
const start = document.querySelector("#start");
const end = document.querySelector("#end");
const mute = document.querySelector("#mute");
const callState = document.querySelector("#call-state");
let busy = false;

const toolbar = document.querySelector("#toolbar");
const compact = document.querySelector("#compact");
const activity = document.querySelector("#activity");
const assistant = document.querySelector("#assistant-name");
const liveTranscript = document.querySelector("#live-transcript");
const liveText = document.querySelector("#live-text");
const shortcut = document.querySelector("#shortcut");
let callStatus = "idle";
let startRequest = 0;

const panels = createPanels(voice, {
  setName: (name) => {
    assistant.textContent = name || "T3 Voice";
  },
  canPreview: () => callStatus === "idle",
});

function showTranscript(text) {
  liveText.textContent = text;
  liveTranscript.hidden = !text;
  if (!text) liveTranscript.open = false;
}

document.querySelector("#clear-transcript").addEventListener("click", () => {
  call.clearTranscript();
  callState.focus();
});

function showCompact(enabled) {
  document.body.classList.toggle("compact", enabled);
  compact.setAttribute("aria-pressed", String(enabled));
  compact.textContent = enabled ? "Agrandir" : "Mini-compagnon";
}

compact.addEventListener("click", async () => {
  const enabled = compact.getAttribute("aria-pressed") !== "true";
  compact.disabled = true;
  try {
    await voice.compact(enabled);
    showCompact(enabled);
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    compact.disabled = false;
    compact.focus();
  }
});

function connected(baseUrl) {
  server.textContent = baseUrl ? new URL(baseUrl).host : "";
  server.hidden = !baseUrl;
  pairing.hidden = Boolean(baseUrl);
  conversation.hidden = !baseUrl;
  forget.hidden = !baseUrl;
  toolbar.hidden = !baseUrl;
  activity.hidden = !baseUrl;
  shortcut.hidden = !baseUrl;
  if (baseUrl) void panels.refresh();
  else {
    panels.clear();
    assistant.textContent = "T3 Voice";
    showTranscript("");
  }
}

const states = {
  idle: "Prêt à parler",
  connecting: "Connexion au serveur vocal…",
  live: "Micro ouvert",
  muted: "Micro coupé",
  muting: "Réactivation du micro…",
  stopping: "Fermeture de la conversation…",
};

const call = createCall({
  voice,
  openMicrophone: () =>
    navigator.mediaDevices.getUserMedia({ audio: true, video: false }),
  createPeer: () => new RTCPeerConnection(),
  audio: new Audio(),
  showTranscript,
  showLevel(local = 0, remote = 0) {
    const level = Math.min(1, Math.max(local, remote));
    conversation.dataset.speaker =
      remote > 0.018 && remote >= local ? "assistant" : "";
    conversation
      .querySelector(".orb")
      .style.setProperty("--voice-scale", String(1 + 0.18 * Math.sqrt(level)));
  },
  update(state, message = "") {
    const focused = document.activeElement;
    callStatus = state;
    panels.callChanged();
    conversation.dataset.state = state;
    callState.textContent = states[state];
    feedback.textContent = message;
    start.hidden = state !== "idle";
    end.hidden = state === "idle" || state === "stopping";
    end.textContent = state === "connecting" ? "Annuler" : "Terminer";
    mute.hidden = !["live", "muted", "muting"].includes(state);
    mute.disabled = state === "muting";
    mute.textContent =
      state === "live" ? "Couper le micro" : "Réactiver le micro";
    forget.disabled = state !== "idle";
    if (
      focused === callState ||
      ([start, end, mute, forget].includes(focused) &&
        (focused.hidden || focused.disabled))
    ) {
      if (state === "idle") start.focus();
      else if (state === "muting") callState.focus();
      else if (focused === callState && !mute.hidden && !mute.disabled)
        mute.focus();
      else if (!end.hidden) end.focus();
      else callState.focus();
    }
  },
});
callState.textContent = states.idle;
start.addEventListener("click", () => {
  const request = ++startRequest;
  void panels.stopPreview().then(() => {
    if (request === startRequest) return call.start();
  });
});
end.addEventListener("click", () => {
  void call.stop();
});
mute.addEventListener("click", () => {
  void call.toggleMute();
});
voice.onStopCapture(() => {
  startRequest++;
  void panels.stopPreview();
  void call.stop("Conversation interrompue par le système.");
});

async function pair(readLink) {
  if (busy || pairing.hidden) return;
  busy = true;
  feedback.textContent = "Jumelage en cours…";
  file.disabled = true;
  form.querySelector("button").disabled = true;
  try {
    connected(await voice.pair(await readLink()));
    feedback.textContent = "";
    start.focus();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    file.disabled = false;
    file.value = "";
    link.value = "";
    form.querySelector("button").disabled = false;
  }
}

async function decodeQr(image) {
  if (image.size > 20 * 1024 * 1024)
    throw new Error("Choisis une image de moins de 20 Mo.");
  let bitmap;
  try {
    bitmap = await createImageBitmap(image);
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
    const result = window.jsQR(pixels.data, pixels.width, pixels.height);
    if (result?.data) return result.data;
  } catch {
    // All decode errors share the same recovery step.
  } finally {
    bitmap?.close();
  }
  throw new Error(
    "QR code illisible. Recadre la capture autour du code et réessaie.",
  );
}

file.addEventListener("change", () => {
  const image = file.files[0];
  if (image) void pair(() => decodeQr(image));
});
document.addEventListener("paste", (event) => {
  if (pairing.hidden) return;
  const image = [...event.clipboardData.files].find((item) =>
    item.type.startsWith("image/"),
  );
  if (image) {
    event.preventDefault();
    void pair(() => decodeQr(image));
  }
});
form.addEventListener("submit", (event) => {
  event.preventDefault();
  void pair(() => link.value);
});
forget.addEventListener("click", async () => {
  if (busy || !window.confirm("Oublier le jumelage sur ce poste ?")) return;
  startRequest++;
  busy = true;
  forget.disabled = true;
  start.disabled = true;
  try {
    await voice.forget();
    connected(null);
    feedback.textContent = "";
    file.focus();
  } catch (error) {
    feedback.textContent = error.message;
  } finally {
    busy = false;
    forget.disabled = false;
    start.disabled = false;
  }
});

try {
  const {
    baseUrl,
    loadError,
    shortcutAvailable,
    compact: compactMode,
  } = await voice.status();
  showCompact(compactMode);
  const keys = navigator.platform.startsWith("Mac")
    ? "⌘ Maj Espace"
    : "Ctrl Maj Espace";
  shortcut.textContent = shortcutAvailable
    ? `${keys} · Ouvrir T3 Voice`
    : "Raccourci global indisponible";
  connected(baseUrl);
  if (loadError && !baseUrl) {
    feedback.textContent =
      "Impossible de relire le jumelage. Déverrouille le stockage du système ou jumelle ce poste à nouveau.";
  }
} catch (error) {
  feedback.textContent = error.message;
}
