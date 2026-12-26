const SESSION_PATH = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SDP_BYTES = 60 * 1024;

function companionBaseUrl(address) {
  const raw =
    /^https:\/\/[^/?#@\\\s]+(\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]*)?$/i.exec(
      address,
    );
  const prefix = raw?.[1] ?? "";
  if (
    !raw ||
    raw[0] !== address ||
    prefix.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error("Expected an HTTPS companion address.");
  }
  const url = new URL(address);
  if (url.pathname !== (prefix || "/") || url.username || url.password) {
    throw new Error("Expected an HTTPS companion address.");
  }
  return url.origin + prefix.replace(/\/$/, "");
}

export function parsePairingLink(text) {
  const invalid = () =>
    new Error(
      "Ce QR code ne contient pas un lien de jumelage T3 Voice valide.",
    );
  if (typeof text !== "string" || text.length > 4096) throw invalid();

  try {
    const link = new URL(text.trim());
    const address = link.searchParams.get("url");
    const code = link.searchParams.get("code");
    if (
      link.protocol !== "t3voice:" ||
      link.hostname !== "pair" ||
      link.username ||
      link.password ||
      link.port ||
      link.pathname ||
      link.hash ||
      link.searchParams.getAll("url").length !== 1 ||
      link.searchParams.getAll("code").length !== 1 ||
      !address ||
      !code ||
      !/^[A-Za-z0-9_-]{1,256}$/.test(code)
    ) {
      throw invalid();
    }
    return { baseUrl: companionBaseUrl(address), code };
  } catch {
    throw invalid();
  }
}

function validToken(token) {
  return (
    typeof token === "string" && /^[A-Za-z0-9._~+/-]{1,1024}={0,2}$/.test(token)
  );
}

export function storedPairing(value) {
  const address = value?.baseUrl ?? value?.origin;
  if (!validToken(value?.token) || typeof address !== "string") {
    throw new Error("Invalid stored pairing.");
  }
  return { baseUrl: companionBaseUrl(address), token: value.token };
}

async function request(fetch, baseUrl, path, { method, token, body }) {
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body) headers["content-type"] = "application/json";
  try {
    return await fetch(new URL(path, `${baseUrl}/`), {
      method,
      headers,
      body: body && JSON.stringify(body),
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    throw new Error(
      "Impossible de joindre le serveur vocal. Vérifie que ce poste peut accéder à son adresse HTTPS, y compris via le VPN requis.",
    );
  }
}

function responseError(response, pairing = false) {
  switch (response.status) {
    case 401:
      return new Error(
        pairing
          ? "Le code a expiré ou a déjà été utilisé. Génère un nouveau QR code."
          : "Le serveur refuse ce jumelage. Oublie-le et génère un nouveau QR code.",
      );
    case 403:
      return new Error(
        "Le serveur a atteint son budget vocal ou refuse cette session.",
      );
    case 429: {
      const seconds = Number(response.headers.get("retry-after"));
      return new Error(
        seconds > 0
          ? `Trop de tentatives. Réessaie dans ${seconds} s.`
          : "Trop de tentatives. Réessaie dans un instant.",
      );
    }
    case 502:
      return new Error(
        "Le moteur vocal n’a pas ouvert la session. Réessaie dans un instant.",
      );
    case 503:
      return new Error(
        "Le service vocal est indisponible. Vérifie le serveur et son moteur vocal.",
      );
    default:
      return new Error(
        `Réponse inattendue du serveur vocal (HTTP ${response.status}).`,
      );
  }
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    throw new Error("Le serveur vocal a envoyé une réponse illisible.");
  }
}

export function createCompanion({ fetch, store, name }) {
  let storage = Promise.resolve();
  let pending;

  // Keep only the most recent failed upload, in memory, until the next call.
  async function flushRecovery() {
    const item = pending;
    if (!item) return;
    if (item.retried) pending = undefined;
    item.retried = true;
    try {
      const response = await authenticated(
        `${transcriptPath(item.id)}/sync`,
        "POST",
        { text: item.text },
      );
      if (response.status < 500 && response.status !== 429 && pending === item)
        pending = undefined;
    } catch {
      // The server can be unreachable during restart. Never surface speech in errors.
    }
  }

  function updateStorage(change) {
    const operation = storage.then(change);
    storage = operation.catch(() => {});
    return operation;
  }

  async function authenticated(path, method, body) {
    const pairing = store.current();
    if (!pairing) throw new Error("Jumelle d’abord ce poste au serveur vocal.");
    const response = await request(fetch, pairing.baseUrl, path, {
      method,
      token: pairing.token,
      body,
    });
    const replacement = response.headers.get("t3voice-token");
    if (validToken(replacement) && replacement !== pairing.token) {
      // Only persistence queues. A slow panel request cannot hold call cleanup.
      await updateStorage(async () => {
        if (store.current() === pairing)
          await store.save({ ...pairing, token: replacement });
      }).catch(() => {});
    }
    return response;
  }

  async function json(path) {
    const response = await authenticated(path, "GET");
    if (path === "activity" && response.status === 503)
      throw new Error(
        "Activité indisponible. Le compagnon se reconnecte peut-être à T3.",
      );
    if (response.status !== 200) throw responseError(response);
    return readJson(response);
  }

  async function write(path, method, body) {
    const response = await authenticated(path, method, body);
    if (method === "DELETE" && response.status === 404) return;
    if (response.status !== 204) throw responseError(response);
  }

  function transcriptPath(id) {
    if (typeof id !== "string" || !SESSION_PATH.test(id))
      throw new Error("Identifiant de transcription invalide.");
    return `transcripts/${id}`;
  }

  async function open(path, sdp, options) {
    if (
      typeof sdp !== "string" ||
      !sdp.startsWith("v=0") ||
      Buffer.byteLength(sdp) > MAX_SDP_BYTES
    )
      throw new Error("Impossible de préparer l’offre audio.");
    const response = await authenticated(path, "POST", { sdp, ...options });
    if (response.status !== 201) throw responseError(response);
    const answer = await readJson(response);
    if (
      typeof answer?.sessionId !== "string" ||
      !SESSION_PATH.test(answer.sessionId)
    ) {
      throw new Error(
        "Le serveur a envoyé un identifiant de session invalide.",
      );
    }
    if (typeof answer.sdp !== "string" || !answer.sdp.startsWith("v=0")) {
      await write(`${path}/${answer.sessionId}`, "DELETE").catch(() => {});
      throw new Error("Le serveur a envoyé une réponse audio invalide.");
    }
    return {
      id: answer.sessionId,
      sdp: answer.sdp,
      ...(path === "sessions" &&
        answer.transcriptSync === true && { transcriptSync: true }),
    };
  }

  return {
    async pair(link) {
      const { baseUrl, code } = parsePairingLink(link);
      const response = await request(fetch, baseUrl, "pair", {
        method: "POST",
        body: { code, name },
      });
      if (response.status !== 200) throw responseError(response, true);
      const { token } = await readJson(response);
      if (!validToken(token))
        throw new Error("Le serveur a envoyé un jeton de jumelage invalide.");
      await store.save({ baseUrl, token });
      return baseUrl;
    },

    forget() {
      pending = undefined;
      return updateStorage(() => store.forget());
    },
    recover(id, text) {
      pending = { id, text };
      return flushRecovery();
    },
    activity: () => json("activity"),
    settings: () => json("voice-settings"),
    saveSettings(settings) {
      const {
        verbosity,
        instructions,
        assistantName,
        codexVoice,
        codexModel,
        codexReasoningEffort,
      } = settings ?? {};
      if (
        ![
          verbosity,
          instructions,
          assistantName,
          codexVoice,
          codexModel,
          codexReasoningEffort,
        ].every((field) => typeof field === "string" && field.length <= 1200)
      ) {
        throw new Error("Réglages vocaux invalides.");
      }
      return write("voice-settings", "PUT", {
        verbosity,
        instructions,
        assistantName,
        codexVoice,
        codexModel,
        codexReasoningEffort,
      });
    },
    history: () => json("transcripts"),
    async transcript(id) {
      const transcript = await json(transcriptPath(id));
      if (transcript?.id !== id || typeof transcript.text !== "string")
        throw new Error("Transcription illisible.");
      return transcript;
    },
    deleteTranscript: (id) => write(transcriptPath(id), "DELETE"),
    exportTranscript: (id) => write(`${transcriptPath(id)}/export`, "POST"),

    async open(sdp, timeZone) {
      if (typeof timeZone !== "string" || timeZone.length > 128)
        throw new Error("Fuseau horaire invalide.");
      const answer = await open("sessions", sdp, { timeZone });
      if (answer.transcriptSync) void flushRecovery();
      else pending = undefined;
      return answer;
    },

    async openPreview(sdp, voice) {
      if (typeof voice !== "string" || voice.length > 120)
        throw new Error("Voix invalide.");
      return open("voice-preview", sdp, { voice });
    },
    playPreview: (id) => write(`voice-preview/${id}/play`, "POST"),
    closePreview: (id) => write(`voice-preview/${id}`, "DELETE"),

    async mute(id, muted) {
      const response = await authenticated(`sessions/${id}/events`, "POST", {
        type: muted ? "mute" : "unmute",
      });
      if (response.status === 404) return false;
      if (response.status !== 204) throw responseError(response);
      return true;
    },

    async close(id) {
      const response = await authenticated(`sessions/${id}`, "DELETE");
      if (response.status !== 204 && response.status !== 404)
        throw responseError(response);
    },
  };
}
