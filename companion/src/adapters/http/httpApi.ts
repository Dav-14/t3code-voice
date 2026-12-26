// Driving adapter: the HTTP API the iPhone app calls. It serves JSON over plain HTTP on
// loopback; the tunnel in front of it adds HTTPS.

import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type AddressInfo, isIPv6 } from "node:net";
import type { DeviceRepositories } from "../../core/deviceRepositories.ts";
import type { DevicePairing } from "../../core/pairing.ts";
import { type RateDecision, RateLimiter } from "../../core/rateLimiter.ts";
import { scrubSecrets } from "../../core/secrets.ts";
import type { ApiServerOptions, RunningApiServer } from "../../ports/apiServer.ts";
import type { DeviceAuth } from "../../ports/deviceAuth.ts";

export interface RateLimit {
  limit: number;
  windowMs: number;
}

export interface HttpApiOptions extends ApiServerOptions {
  auth: DeviceAuth;
  repositories: DeviceRepositories;
  devicePairing: DevicePairing;
  limits?: { perIp: RateLimit; perDevice: RateLimit };
  /** Current time in milliseconds; injectable for tests. */
  now?: () => number;
  /** Where operational warnings go; stderr by default. */
  log?: (line: string) => void;
}

const DEFAULT_LIMITS = {
  perIp: { limit: 120, windowMs: 60_000 },
  perDevice: { limit: 60, windowMs: 60_000 },
};

export async function startHttpApi(options: HttpApiOptions): Promise<RunningApiServer> {
  const serverInstance = randomUUID();
  const limits = options.limits ?? DEFAULT_LIMITS;
  const perIp = new RateLimiter({ ...limits.perIp, now: options.now });
  const perDevice = new RateLimiter({ ...limits.perDevice, now: options.now });
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  let warnedAboutProxy = false;

  const server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      // For example a device list with loose permissions. The caller learns nothing.
      const message = error instanceof Error ? error.message : String(error);
      log(`t3-voice: request failed: ${scrubSecrets(message)}`);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    });
  });
  // Slow clients must not hold connections open.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => resolve());
  });
  const { address, port } = server.address() as AddressInfo;

  return {
    url: `http://${address.includes(":") ? `[${address}]` : address}:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  function notFound(
    request: IncomingMessage,
    response: ServerResponse,
    route:
      | "repositories"
      | "voice-preview"
      | "transcript-sync"
      | "transcript-export"
      | "transcripts"
      | "session-close"
      | "session-event"
      | "unstripped-prefix"
      | "sessions-unmatched"
      | "other",
  ) {
    // Use a fresh reference, never a request header, path, device or session ID.
    const id = randomUUID();
    const method = ["GET", "POST", "PUT", "DELETE"].includes(request.method ?? "")
      ? request.method
      : "other";
    response.setHeader("t3voice-error-id", id);
    response.setHeader("cache-control", "no-store");
    log(`t3-voice: HTTP 404 method=${method} route=${route} id=${id}`);
    return sendJson(response, 404, { error: "not_found" });
  }

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const peer = request.socket.remoteAddress ?? "unknown";
    const fromProxy = isLoopback(peer) && hasForwardingHeader(request);
    if (options.clientIpHeader === undefined && fromProxy && !warnedAboutProxy) {
      warnedAboutProxy = true;
      log(
        't3-voice: requests come through a proxy, but "server.clientIpHeader" is not set, ' +
          "so every caller shares one per-IP limit. Set it (cf-connecting-ip behind Cloudflare).",
      );
    }
    // Counted before the token check, so guessing tokens is throttled too.
    const ip = clientIp(request, peer, options.clientIpHeader);
    if (refused(response, perIp.take(rateKey(ip)))) return;

    const path = new URL(request.url ?? "/", "http://companion").pathname;
    const route = `${request.method} ${path}`;
    // The only route a device calls before it has a token.
    if (route === "POST /pair") return pair(request, response);

    const token = bearerToken(request);
    const authentication = token === null ? null : await options.auth.authenticate(token);
    if (authentication === null) return unauthorized(response);
    if (refused(response, perDevice.take(authentication.device.id))) return;
    if (authentication.replacementToken !== null) {
      // The app stores it and sends it from the next request on.
      response.setHeader("t3voice-token", authentication.replacementToken);
      response.setHeader("cache-control", "no-store");
    }

    const deviceId = authentication.device.id;
    switch (route) {
      case "GET /repositories":
      case "PUT /repositories": {
        if (options.repositories.managedByServer)
          return notFound(request, response, "repositories");
        response.setHeader("cache-control", "no-store");
        try {
          if (request.method === "GET") {
            const result = await options.repositories.read(deviceId);
            return result ? sendJson(response, 200, result) : unauthorized(response);
          }
          if (!(await options.repositories.save(deviceId, await readJson(request))))
            return sendJson(response, 400, { error: "invalid_repository" });
          response.writeHead(204);
          return response.end();
        } catch {
          return sendJson(response, 503, { error: "repositories_unavailable" });
        }
      }
      case "GET /voice-settings": {
        response.setHeader("cache-control", "no-store");
        const result = await options.preferences.read(deviceId);
        return result ? sendJson(response, 200, result) : unauthorized(response);
      }
      case "PUT /voice-settings": {
        const saved = await options.preferences.save(deviceId, await readJson(request, 8192));
        if (!saved) return sendJson(response, 400, { error: "invalid_voice_settings" });
        response.writeHead(204);
        return response.end();
      }
      case "POST /sessions":
        return openSession(request, response, authentication.device.id);
      case "GET /activity": {
        const activity = options.activity();
        if (activity === null) return sendJson(response, 503, { error: "t3_unavailable" });
        const name = (await options.preferences.current(deviceId))?.assistantName;
        response.setHeader("cache-control", "no-store");
        return sendJson(response, 200, name ? { ...activity, assistantName: name } : activity);
      }
    }
    if (path === "/voice-preview" || path.startsWith("/voice-preview/")) {
      response.setHeader("cache-control", "no-store");
      const sessions = options.voiceSessions;
      if (route === "POST /voice-preview") {
        const body = await readJson(request, MAX_OFFER_BYTES);
        if (!previewAudio(body?.sdp)) return sendJson(response, 400, { error: "invalid_offer" });
        if (typeof body.voice !== "string" || Object.keys(body).length !== 2)
          return sendJson(response, 400, { error: "invalid_voice" });
        const result = await sessions.openPreview(deviceId, body.sdp, body.voice);
        switch (result.status) {
          case "opened":
            if (response.destroyed) {
              await sessions.closePreview(deviceId, result.sessionId);
              return;
            }
            return sendJson(response, 201, { sessionId: result.sessionId, sdp: result.sdpAnswer });
          case "busy":
            return sendJson(response, 409, { error: "session_active" });
          case "invalid_voice":
            return sendJson(response, 400, { error: "invalid_voice" });
          case "unavailable":
            return sendJson(response, 503, { error: "preview_unavailable" });
        }
      }
      const match = /^\/voice-preview\/([A-Za-z0-9_-]{1,64})(\/play)?$/.exec(path);
      if (match?.[1]) {
        const id = match[1];
        if (match[2] && request.method === "POST") {
          if (hasBody(request)) return sendJson(response, 400, { error: "unexpected_body" });
          const playback = await sessions.playPreview(deviceId, id);
          if (playback === "failed")
            return sendJson(response, 503, { error: "preview_unavailable" });
          if (playback === "played") {
            response.writeHead(204);
            return response.end();
          }
        }
        if (
          !match[2] &&
          request.method === "DELETE" &&
          (await sessions.closePreview(deviceId, id))
        ) {
          response.writeHead(204);
          return response.end();
        }
      }
      return notFound(request, response, "voice-preview");
    }
    if (path === "/transcripts" || path.startsWith("/transcripts/")) {
      response.setHeader("cache-control", "no-store");
      const history = options.voiceSessions;
      if (route === "GET /transcripts") {
        return sendJson(response, 200, { transcripts: history.transcripts(deviceId) });
      }
      const syncId = /^\/transcripts\/([A-Za-z0-9_-]{1,64})\/sync$/.exec(path)?.[1];
      if (syncId && request.method === "POST") {
        // Allow for JSON escaping of each UTF-16 code unit.
        const body = await readJson(request, 6 * 32768 + 128);
        if (typeof body?.text !== "string" || Object.keys(body).length !== 1)
          return sendJson(response, 400, { error: "invalid_transcript" });
        if (!(await options.repositories.forSession(deviceId))?.archiveVoice)
          return notFound(request, response, "transcript-sync");
        switch (history.syncTranscript(deviceId, syncId, body.text)) {
          case "invalid":
            return sendJson(response, 400, { error: "invalid_transcript" });
          case "missing":
            return notFound(request, response, "transcript-sync");
          case "conflict":
            return sendJson(response, 409, { error: "transcript_conflict" });
          case "saved":
            response.writeHead(204);
            return response.end();
        }
      }
      const exportId = /^\/transcripts\/([A-Za-z0-9_-]{1,64})\/export$/.exec(path)?.[1];
      if (exportId && request.method === "POST") {
        if (hasBody(request)) return sendJson(response, 400, { error: "unexpected_body" });
        const transcript = history.transcript(deviceId, exportId);
        if (!transcript) return notFound(request, response, "transcript-export");
        if (transcript.bothSpeakers) return sendJson(response, 503, { error: "export_disabled" });
        const archive = await options.repositories.archive(
          deviceId,
          history.exportTarget(deviceId, exportId),
        );
        if (!archive) return sendJson(response, 503, { error: "export_disabled" });
        try {
          const exported = await archive.save(transcript, () =>
            history.canPublish(deviceId, exportId),
          );
          if (exported === "gone") return notFound(request, response, "transcript-export");
          if (exported === "conflict") return sendJson(response, 409, { error: "export_conflict" });
          history.markExported(deviceId, exportId);
        } catch {
          log(
            "t3-voice: cannot archive transcript. Check the export directory permissions and space.",
          );
          return sendJson(response, 503, { error: "export_unavailable" });
        }
        response.writeHead(204);
        return response.end();
      }
      const id = /^\/transcripts\/([A-Za-z0-9_-]{1,64})$/.exec(path)?.[1];
      if (id && request.method === "GET") {
        const transcript = history.transcript(deviceId, id);
        if (transcript) {
          const { bothSpeakers, ...detail } = transcript;
          return sendJson(response, 200, {
            ...detail,
            exportAvailable:
              !bothSpeakers &&
              (await options.repositories.archive(deviceId, history.exportTarget(deviceId, id))) !==
                undefined,
          });
        }
      }
      if (id && request.method === "DELETE" && history.deleteTranscript(deviceId, id)) {
        response.writeHead(204);
        return response.end();
      }
      return notFound(request, response, "transcripts");
    }
    const eventsOf = /^\/sessions\/([A-Za-z0-9_-]{1,64})\/events$/.exec(path)?.[1];
    if (request.method === "POST" && eventsOf !== undefined) {
      return sessionEvent(request, response, authentication.device.id, eventsOf);
    }
    const sessionId = /^\/sessions\/([A-Za-z0-9_-]{1,64})$/.exec(path)?.[1];
    if (request.method === "GET" && sessionId !== undefined) {
      response.setHeader("cache-control", "no-store");
      const state = options.voiceSessions.sessionState(authentication.device.id, sessionId);
      if (state === "restarting") return sendJson(response, 503, { error: state });
      return sendJson(response, 200, { serverInstance, active: state === "active" });
    }
    if (request.method === "DELETE" && sessionId !== undefined) {
      const closed = await options.voiceSessions.close(authentication.device.id, sessionId);
      if (!closed) return notFound(request, response, "session-close");
      response.writeHead(204);
      return response.end();
    }
    return notFound(
      request,
      response,
      path.startsWith("/t3-voice/")
        ? "unstripped-prefix"
        : path.startsWith("/sessions/")
          ? "sessions-unmatched"
          : "other",
    );
  }

  async function openSession(request: IncomingMessage, response: ServerResponse, deviceId: string) {
    const body = await readJson(request, MAX_OFFER_BYTES);
    const sdpOffer = body?.sdp;
    if (typeof sdpOffer !== "string" || !sdpOffer.startsWith("v=0")) {
      return sendJson(response, 400, { error: "invalid_offer" });
    }
    const timeZone = typeof body?.timeZone === "string" ? body.timeZone : null;
    const settings = await options.preferences.current(deviceId);
    if (!settings) return unauthorized(response);
    const repositories = await options.repositories.forSession(deviceId);
    if (!repositories) return sendJson(response, 503, { error: "repositories_unavailable" });
    const recovery = body?.recoverFrom !== undefined;
    if (
      recovery &&
      (typeof body?.recoverFrom !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.recoverFrom))
    )
      return sendJson(response, 400, { error: "invalid_recovery" });
    const result = await options.voiceSessions.open(deviceId, {
      ...(recovery && { recoverFrom: body?.recoverFrom as string }),
      sdpOffer,
      timeZone,
      settings,
      ...repositories,
    });
    switch (result.status) {
      case "busy":
        return sendJson(response, 409, { error: "session_active" });
      case "opened":
        response.writeHead(201, {
          "content-type": "application/json",
          "cache-control": "no-store",
        });
        return response.end(
          JSON.stringify({
            sessionId: result.sessionId,
            sdp: result.sdpAnswer,
            serverInstance,
            ...(repositories.archiveVoice && { transcriptSync: true }),
          }),
        );
      case "unavailable":
        return sendJson(response, 503, { error: "voice_unavailable" });
      case "failed":
        return sendJson(response, 502, { error: "voice_engine_failed" });
      case "budget_reached":
        return sendJson(response, 403, { error: "budget_reached" });
    }
  }

  /** Mute and unmute; the other events of the spec come with #26. */
  async function sessionEvent(
    request: IncomingMessage,
    response: ServerResponse,
    deviceId: string,
    sessionId: string,
  ) {
    const type = (await readJson(request))?.type;
    if (type !== "mute" && type !== "unmute") {
      return sendJson(response, 400, { error: "invalid_event" });
    }
    if (!options.voiceSessions.handleEvent(deviceId, sessionId, type)) {
      return notFound(request, response, "session-event");
    }
    response.writeHead(204);
    return response.end();
  }

  async function pair(request: IncomingMessage, response: ServerResponse) {
    const body = await readJson(request);
    const code = typeof body?.code === "string" ? body.code : "";
    const result = await options.devicePairing.pair(code, deviceName(body?.name));
    if (result.status === "limited") {
      return refused(response, { allowed: false, retryAfterMs: result.retryAfterMs });
    }
    if (result.status === "refused") return unauthorized(response);
    response.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    response.end(JSON.stringify({ token: result.token, device: result.device }));
  }
}

/** No detail: a caller must not learn whether a token or code exists, expired or was revoked. */
function unauthorized(response: ServerResponse) {
  response.writeHead(401);
  response.end();
}

const MAX_BODY_BYTES = 4096;
/** A WebRTC offer with its ICE candidates takes a few kilobytes. */
const MAX_OFFER_BYTES = 64 * 1024;

/** The JSON body, or null when it is missing, too big or not JSON. */
// biome-ignore lint/suspicious/noExplicitAny: the caller checks the fields it needs.
async function readJson(request: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<any | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null;
  }
}

function hasBody(request: IncomingMessage) {
  return (
    request.headers["transfer-encoding"] !== undefined ||
    Number(request.headers["content-length"] ?? 0) !== 0
  );
}

// One audio track, no data channel. Older clients only receive. New clients send
// synthetic silence to drive Codex playback. SDP cannot verify the audio contents.
function previewAudio(offer: unknown): offer is string {
  if (typeof offer !== "string" || /\r(?!\n)|\0/.test(offer)) return false;
  const lines = offer.split(/\r?\n/);
  if (lines[0] !== "v=0") return false;
  let audio = false;
  let receive = false;
  for (const line of lines) {
    if (line !== line.trimStart()) return false;
    if (/^m=/i.test(line)) {
      if (audio || !line.startsWith("m=audio ")) return false;
      audio = true;
    }
    if (/^a=(sendonly|sendrecv|inactive|recvonly)/i.test(line)) {
      if (!audio || receive || (line !== "a=recvonly" && line !== "a=sendrecv")) return false;
      receive = true;
    }
  }
  return receive;
}

function deviceName(value: unknown): string {
  // Printed by `t3-voice devices list`: no control characters, which could rewrite the terminal.
  const name = typeof value === "string" ? value.replace(/\p{Cc}/gu, "").trim() : "";
  return name === "" ? "iPhone" : name.slice(0, 64);
}

/** Answers 429 when the limiter refused the request. */
function refused(response: ServerResponse, decision: RateDecision): boolean {
  if (decision.allowed) return false;
  response.writeHead(429, { "retry-after": String(Math.ceil(decision.retryAfterMs / 1000)) });
  response.end();
  return true;
}

function clientIp(request: IncomingMessage, peer: string, header: string | undefined): string {
  // Only a local proxy (cloudflared) may say who the caller is; anyone else could lie.
  if (header === undefined || !isLoopback(peer)) return peer;
  const forwarded = request.headers[header.toLowerCase()];
  if (typeof forwarded !== "string") return peer;
  // A list ("client, proxy") may start with values the caller wrote; the proxy appends
  // the address it saw, so only the last one can be trusted.
  const last = forwarded.split(",").at(-1)?.trim() ?? "";
  return last === "" ? peer : last;
}

/** IPv6 callers usually hold a whole /64, so they are counted by that prefix. */
function rateKey(ip: string): string {
  const address = ip.split("%")[0] ?? ip;
  if (!isIPv6(address) || address.includes(".")) return ip;
  const [head = "", tail] = address.split("::");
  const headGroups = head === "" ? [] : head.split(":");
  const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = Array(8 - headGroups.length - tailGroups.length).fill("0");
  const groups = tail === undefined ? headGroups : [...headGroups, ...zeros, ...tailGroups];
  return `${groups
    .slice(0, 4)
    .map((group) => group.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":")}::/64`;
}

function hasForwardingHeader(request: IncomingMessage): boolean {
  const headers = request.headers;
  return (
    headers["cf-connecting-ip"] !== undefined ||
    headers["x-forwarded-for"] !== undefined ||
    headers.forwarded !== undefined
  );
}

function isLoopback(address: string): boolean {
  return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function bearerToken(request: IncomingMessage): string | null {
  const match = /^Bearer ([^\s]+)$/.exec(request.headers.authorization ?? "");
  return match?.[1] ?? null;
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}
