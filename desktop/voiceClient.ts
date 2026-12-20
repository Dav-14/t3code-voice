// Main process only. The renderer cannot select a host, port, HTTP path or bearer.
import { createHash, randomBytes } from "node:crypto";
import type { DesktopVoiceRequest, DesktopVoiceResult } from "@t3tools/contracts";

export const voicePort = 8787;

export class VoiceClient {
  private code = randomBytes(32).toString("base64url");
  private token = "";
  private queue = Promise.resolve();

  // Serialize rotation and control messages for this environment.
  run(input: DesktopVoiceRequest, resolvePort: () => Promise<number>): Promise<DesktopVoiceResult> {
    const next = this.queue.then(() => this.execute(input, resolvePort));
    this.queue = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async execute(
    input: DesktopVoiceRequest,
    resolvePort: () => Promise<number>,
  ): Promise<DesktopVoiceResult> {
    const fingerprint = () => createHash("sha256").update(this.code).digest("hex");
    if (input.action === "status") {
      return this.token ? { state: "ready" } : { state: "authorize", fingerprint: fingerprint() };
    }
    if (input.action === "pair" && this.token) return { state: "ready" };
    if (input.action !== "pair" && !this.token)
      return { state: "authorize", fingerprint: fingerprint() };

    let path: string;
    let body;
    switch (input.action) {
      case "pair":
        path = "/pair";
        body = { code: this.code, name: "T3 Desktop" };
        break;
      case "open":
        if (!input.sdp.startsWith("v=0") || input.sdp.length > 65536) return { state: "failed" };
        path = "/sessions";
        body = { sdp: input.sdp, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
        break;
      default:
        if (!/^[\w-]{1,64}$/.test(input.sessionId)) return { state: "failed" };
        path = "/sessions/" + input.sessionId;
        if (input.action !== "close") {
          path += "/events";
          body = { type: input.action };
        }
    }

    const port = await resolvePort();
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: body ? "POST" : "DELETE",
      headers: {
        // Forward ports can be reassigned after disconnect. Do not pool across routes.
        Connection: "close",
        "Content-Type": "application/json",
        ...(this.token ? { Authorization: "Bearer " + this.token } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30000),
      redirect: "error",
    });
    if (response.status === 401) {
      if (this.token) {
        this.token = "";
        this.code = randomBytes(32).toString("base64url");
      }
      return { state: "authorize", fingerprint: fingerprint() };
    }
    const replacement = response.headers.get("t3voice-token");
    if (this.token && replacement && /^[\w-]{43}$/.test(replacement)) this.token = replacement;
    if (response.status === 404 && input.action === "close") return { state: "ready" };
    if (!response.ok) return { state: "failed" };
    if (input.action === "pair") {
      const { token } = await response.json();
      if (typeof token !== "string" || !/^[\w-]{43}$/.test(token)) return { state: "failed" };
      this.token = token;
      this.code = "";
    }
    if (input.action === "open") {
      const { sessionId, sdp } = await response.json();
      if (
        typeof sessionId !== "string" ||
        !/^[\w-]{1,64}$/.test(sessionId) ||
        typeof sdp !== "string" ||
        !sdp.startsWith("v=0")
      )
        return { state: "failed" };
      return { state: "opened", sessionId, sdp };
    }
    return { state: "ready" };
  }
}
