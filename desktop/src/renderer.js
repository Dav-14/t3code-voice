import { createCall } from "./call.js";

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

function connected(baseUrl) {
  server.textContent = baseUrl ? new URL(baseUrl).host : "";
  server.hidden = !baseUrl;
  pairing.hidden = Boolean(baseUrl);
  conversation.hidden = !baseUrl;
  forget.hidden = !baseUrl;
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
  update(state, message = "") {
    const focused = document.activeElement;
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
  void call.start();
});
end.addEventListener("click", () => {
  void call.stop();
});
mute.addEventListener("click", () => {
  void call.toggleMute();
});
voice.onStopCapture(() => {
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
  if (busy) return;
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
  const { baseUrl, loadError } = await voice.status();
  connected(baseUrl);
  if (loadError && !baseUrl) {
    feedback.textContent =
      "Impossible de relire le jumelage. Déverrouille le stockage du système ou jumelle ce poste à nouveau.";
  }
} catch (error) {
  feedback.textContent = error.message;
}
