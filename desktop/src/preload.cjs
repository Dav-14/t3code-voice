const { contextBridge, ipcRenderer } = require("electron");

async function invoke(channel, ...args) {
  const response = await ipcRenderer.invoke(channel, ...args);
  if (response.error) throw new Error(response.error);
  return response.value;
}

contextBridge.exposeInMainWorld("voice", {
  status: () => invoke("voice:status"),
  pair: (link) => invoke("voice:pair", link),
  forget: () => invoke("voice:forget"),
  microphone: () => invoke("voice:microphone"),
  open: (sdp, timeZone) => invoke("voice:open", sdp, timeZone),
  mute: (muted) => invoke("voice:mute", muted),
  end: (snapshot) => invoke("voice:end", snapshot),
  activity: () => invoke("voice:activity"),
  settings: () => invoke("voice:settings"),
  saveSettings: (settings) => invoke("voice:save-settings", settings),
  history: () => invoke("voice:history"),
  transcript: (id) => invoke("voice:transcript", id),
  deleteTranscript: (id) => invoke("voice:delete-transcript", id),
  exportTranscript: (id) => invoke("voice:export-transcript", id),
  previewOpen: (sdp, name) => invoke("voice:preview-open", sdp, name),
  previewPlay: () => invoke("voice:preview-play"),
  previewEnd: () => invoke("voice:preview-end"),
  compact: (enabled) => invoke("voice:compact", enabled),
  onStopCapture: (listener) =>
    ipcRenderer.on("voice:stop-capture", () => listener()),
});
