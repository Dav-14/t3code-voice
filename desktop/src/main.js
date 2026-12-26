import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  nativeTheme,
  net,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  systemPreferences,
} from "electron";
import { createCompanion, storedPairing } from "./companion.js";
import { createSession } from "./session.js";

const page = "t3voice-app://desktop/";
const assets = new Map([
  ["/", ["./index.html", "text/html; charset=utf-8"]],
  ["/styles.css", ["./styles.css", "text/css; charset=utf-8"]],
  ["/renderer.js", ["./renderer.js", "text/javascript; charset=utf-8"]],
  ...["call", "panels", "preview", "transcript"].map((name) => [
    `/${name}.js`,
    [`./${name}.js`, "text/javascript; charset=utf-8"],
  ]),
  [
    "/jsQR.js",
    ["../node_modules/jsqr/dist/jsQR.js", "text/javascript; charset=utf-8"],
  ],
]);
const policy =
  "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
let window;
let microphoneAllowed = false;
let microphoneRequest = 0;
let screenLocked = false;
let quitting = false;
let fullBounds;
let shortcutAvailable = false;

function focusWindow() {
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: "t3voice-app",
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", focusWindow);
  app
    .whenReady()
    .then(start)
    .catch(() => {
      dialog.showErrorBox("T3 Voice", "Impossible d’ouvrir l’application.");
      app.quit();
    });
}

async function start() {
  const localSession = session.defaultSession;
  localSession.protocol.handle("t3voice-app", async (request) => {
    const url = new URL(request.url);
    const asset = url.host === "desktop" && assets.get(url.pathname);
    if (!asset || request.method !== "GET")
      return new Response(null, { status: 404 });
    const [path, contentType] = asset;
    const body = await readFile(new URL(path, import.meta.url));
    return new Response(body, {
      headers: {
        "content-type": contentType,
        "content-security-policy": policy,
        "x-content-type-options": "nosniff",
      },
    });
  });
  localSession.setPermissionCheckHandler(
    (contents, permission, origin, details) =>
      microphoneAllowed &&
      !screenLocked &&
      contents === window?.webContents &&
      permission === "media" &&
      origin.replace(/\/$/, "") === page.slice(0, -1) &&
      details.isMainFrame &&
      details.mediaType === "audio",
  );
  localSession.setPermissionRequestHandler(
    (contents, permission, callback, details) => {
      callback(
        Boolean(
          microphoneAllowed &&
            !screenLocked &&
            contents === window?.webContents &&
            permission === "media" &&
            details.isMainFrame &&
            details.requestingUrl === page &&
            details.mediaTypes?.length === 1 &&
            details.mediaTypes[0] === "audio",
        ),
      );
    },
  );

  const store = await loadStore(join(app.getPath("userData"), "pairing.bin"));
  const companion = createCompanion({
    store,
    fetch: net.fetch,
    name:
      process.platform === "darwin" ? "T3 Voice (macOS)" : "T3 Voice (Windows)",
  });
  const call = createSession(companion);
  const preview = createSession({
    open: companion.openPreview,
    close: companion.closePreview,
    play: companion.playPreview,
  });
  let pairingBusy = false;

  function handle(channel, handler) {
    ipcMain.handle(channel, async (event, ...args) => {
      if (
        !window ||
        event.sender !== window.webContents ||
        event.senderFrame !== window.webContents.mainFrame ||
        event.senderFrame.url !== page
      ) {
        return { error: "Action refusée." };
      }
      try {
        return { value: await handler(...args) };
      } catch (error) {
        return {
          error: error instanceof Error ? error.message : "Action impossible.",
        };
      }
    });
  }

  handle("voice:status", () => ({
    baseUrl: store.current()?.baseUrl ?? null,
    loadError: store.loadError(),
    shortcutAvailable,
    compact: Boolean(fullBounds),
  }));
  handle("voice:pair", async (link) => {
    if (pairingBusy || store.current())
      throw new Error("Un jumelage existe déjà ou est en cours.");
    pairingBusy = true;
    try {
      await store.requireEncryption();
      return await companion.pair(link);
    } finally {
      pairingBusy = false;
    }
  });
  handle("voice:forget", async () => {
    if (pairingBusy) throw new Error("Un jumelage est en cours.");
    pairingBusy = true;
    try {
      microphoneRequest++;
      microphoneAllowed = false;
      await Promise.all([call.end(), preview.end()]);
      await companion.forget();
    } finally {
      pairingBusy = false;
    }
  });
  handle("voice:microphone", async () => {
    if (
      !window.isFocused() ||
      !store.current() ||
      screenLocked ||
      pairingBusy ||
      preview.active() ||
      quitting
    )
      return false;
    const request = ++microphoneRequest;
    const allowed =
      process.platform !== "darwin" ||
      (await systemPreferences.askForMediaAccess("microphone"));
    if (request !== microphoneRequest) return false;
    microphoneAllowed =
      allowed && !screenLocked && !quitting && Boolean(window?.isFocused());
    return microphoneAllowed;
  });
  handle("voice:open", (sdp, timeZone) => {
    if (
      !microphoneAllowed ||
      screenLocked ||
      quitting ||
      pairingBusy ||
      preview.active()
    ) {
      throw new Error("Le microphone est indisponible.");
    }
    microphoneAllowed = false;
    return call.open(sdp, timeZone);
  });
  handle("voice:mute", (muted) => call.mute(muted));
  handle("voice:end", (snapshot) => {
    microphoneRequest++;
    microphoneAllowed = false;
    return call.end(snapshot);
  });

  for (const [channel, operation] of Object.entries({
    activity: companion.activity,
    settings: companion.settings,
    "save-settings": companion.saveSettings,
    history: companion.history,
    transcript: companion.transcript,
    "delete-transcript": companion.deleteTranscript,
    "export-transcript": companion.exportTranscript,
  })) {
    handle(`voice:${channel}`, (...args) => {
      if (pairingBusy || quitting) throw new Error("Le jumelage change.");
      return operation(...args);
    });
  }

  handle("voice:preview-open", (sdp, name) => {
    if (
      !window.isFocused() ||
      call.active() ||
      microphoneAllowed ||
      screenLocked ||
      quitting ||
      pairingBusy
    )
      throw new Error("L’aperçu vocal est indisponible pendant un appel.");
    return preview.open(sdp, name);
  });
  handle("voice:preview-play", () => preview.play());
  handle("voice:preview-end", () => preview.end());

  handle("voice:compact", (compact) => {
    if (
      typeof compact !== "boolean" ||
      !store.current() ||
      pairingBusy ||
      quitting
    )
      throw new Error("Le mini-compagnon est indisponible.");
    if (window.isFullScreen())
      throw new Error("Quitte le plein écran pour changer de mode.");
    if (compact && !fullBounds) {
      fullBounds = window.getNormalBounds();
      if (window.isMaximized()) window.unmaximize();
      const { x, y, width, height } =
        screen.getDisplayMatching(fullBounds).workArea;
      window.setMinimumSize(320, 290);
      window.setBounds({
        x: x + Math.max(0, width - 356),
        y: y + Math.max(0, height - 326),
        width: 340,
        height: 310,
      });
      window.setAlwaysOnTop(true);
      window.setOpacity(0.9);
    } else if (!compact && fullBounds) {
      window.setAlwaysOnTop(false);
      window.setOpacity(1);
      window.setMinimumSize(415, 470);
      window.setBounds(fullBounds);
      fullBounds = undefined;
    }
  });

  function stopCapture() {
    microphoneRequest++;
    microphoneAllowed = false;
    const ended = Promise.allSettled([call.end(), preview.end()]);
    // The renderer can go away while the main process is closing the server call.
    try {
      if (window && !window.webContents.isDestroyed()) {
        window.webContents.send("voice:stop-capture");
      }
    } catch {}
    return ended;
  }

  powerMonitor.on("lock-screen", () => {
    screenLocked = true;
    void stopCapture();
  });
  powerMonitor.on("unlock-screen", () => {
    screenLocked = false;
  });
  powerMonitor.on("suspend", () => {
    void stopCapture();
  });

  function openWindow() {
    if (window || quitting) return;
    window = new BrowserWindow({
      width: 580,
      height: 760,
      autoHideMenuBar: true,
      minWidth: 415,
      minHeight: 470,
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#131522" : "#f0f1f8",
      webPreferences: {
        preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        autoplayPolicy: "no-user-gesture-required",
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-frame-navigate", (event) =>
      event.preventDefault(),
    );
    window.webContents.on(
      "did-start-navigation",
      ({ isMainFrame, isSameDocument }) => {
        if (isMainFrame && !isSameDocument) void stopCapture();
      },
    );
    window.webContents.on("render-process-gone", () => {
      void stopCapture();
    });
    window.on("closed", () => {
      window = undefined;
      fullBounds = undefined;
      void stopCapture();
    });
    void window.loadURL(page);
  }

  shortcutAvailable = globalShortcut.register(
    "CommandOrControl+Shift+Space",
    () => {
      if (screenLocked || quitting) return;
      openWindow();
      focusWindow();
    },
  );
  app.on("activate", () => {
    openWindow();
    focusWindow();
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin" && !quitting) app.quit();
  });
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    globalShortcut.unregisterAll();
    window?.destroy();
    // Keep the process alive long enough to clean up an opening call.
    void stopCapture().finally(() => app.quit());
  });
  openWindow();
}

async function loadStore(path) {
  let value;
  let loadError = false;

  async function requireEncryption() {
    // Desktop builds target Windows and macOS, where the OS provides the storage key.
    if (
      !["darwin", "win32"].includes(process.platform) ||
      !(await safeStorage.isAsyncEncryptionAvailable())
    ) {
      throw new Error("Le stockage sécurisé de ce poste est indisponible.");
    }
  }

  async function save(next) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await requireEncryption();
      const encrypted = await safeStorage.encryptStringAsync(
        JSON.stringify(next),
      );
      await writeFile(temporary, encrypted, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
      value = next;
      loadError = false;
    } catch {
      throw new Error(
        "Impossible d’enregistrer le jumelage dans le stockage sécurisé.",
      );
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
  }

  try {
    const encrypted = await readFile(path);
    await requireEncryption();
    const decoded = await safeStorage.decryptStringAsync(encrypted);
    value = storedPairing(JSON.parse(decoded.result));
    if (decoded.shouldReEncrypt) await save(value);
  } catch (error) {
    if (error?.code !== "ENOENT") loadError = true;
  }

  return {
    current: () => value,
    loadError: () => loadError,
    requireEncryption,
    save,
    async forget() {
      await rm(path, { force: true });
      value = undefined;
      loadError = false;
    },
  };
}
