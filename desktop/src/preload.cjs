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
  end: () => invoke("voice:end"),
  onStopCapture: (listener) =>
    ipcRenderer.on("voice:stop-capture", () => listener()),
});
