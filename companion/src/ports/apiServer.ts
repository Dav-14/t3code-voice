// The HTTP API as `t3-voice serve` starts it.

import type { AssistantTranscript, ExportTarget, TranscriptSummary } from "./taskRegistry.ts";

export interface VoiceSettings {
  assistantName?: string;
  verbosity: "minimal" | "concise" | "detailed";
  instructions: string;
  codexModel: string;
  codexReasoningEffort: string;
  codexVoice: string;
}

export interface VoiceModel {
  model: string;
  efforts: string[];
}

export interface ApiServerOptions {
  preferences: {
    current(id: string): Promise<VoiceSettings | null>;
    read(id: string): Promise<{
      settings: VoiceSettings;
      defaults: VoiceSettings;
      models: VoiceModel[];
      voices: string[];
    } | null>;
    save(id: string, value: unknown): Promise<boolean>;
  };
  host: string;
  port: number;
  /** Header a local proxy sets to the caller's IP, e.g. "cf-connecting-ip". */
  clientIpHeader?: string;
  /** What GET /activity answers, or null while the companion is not connected to T3. */
  activity(): Activity | null;
  voiceSessions: VoiceSessions;
}

export interface RunningApiServer {
  url: string;
  close(): Promise<void>;
}

/** The small task list the app shows. */
export interface Activity {
  running: ActivityItem[];
  finished: ActivityItem[];
}

export interface ActivityItem {
  threadId: string;
  title: string;
  /** The project's title, or null when T3 did not send the project. */
  project: string | null;
  state: "running" | "waiting_for_input" | "waiting_for_approval" | "completed" | "failed";
  /** ISO date of the thread's last change. */
  updatedAt: string;
}

/** Voice sessions, as the HTTP API opens and ends them for a paired device. */
export type OpenPreviewResult =
  | { status: "opened"; sessionId: string; sdpAnswer: string }
  | { status: "busy" | "invalid_voice" | "unavailable" };

export type PreviewPlayback = "played" | "failed" | "missing";

export type TranscriptSyncResult = "saved" | "invalid" | "missing" | "conflict";

export interface VoiceSessions {
  openPreview(deviceId: string, sdpOffer: string, voice: string): Promise<OpenPreviewResult>;
  playPreview(deviceId: string, sessionId: string): Promise<PreviewPlayback>;
  closePreview(deviceId: string, sessionId: string): Promise<boolean>;
  canPublish(deviceId: string, id: string): Promise<boolean>;
  markExported(deviceId: string, id: string): void;
  exportTarget(deviceId: string, id: string): ExportTarget | null;
  transcripts(deviceId: string): TranscriptSummary[];
  transcript(deviceId: string, id: string): AssistantTranscript | null;
  syncTranscript(deviceId: string, id: string, text: string): TranscriptSyncResult;
  deleteTranscript(deviceId: string, id: string): boolean;
  /**
   * Opens a session for the device with its SDP offer. A session the device still has open
   * is closed first: a device has one session at most.
   */
  open(deviceId: string, request: OpenSessionRequest): Promise<OpenSessionResult>;
  /** Ends the device's session. False when the device has no session with this id. */
  close(deviceId: string, sessionId: string): Promise<boolean>;
  sessionState(deviceId: string, sessionId: string): "active" | "inactive" | "restarting";
  handleEvent(deviceId: string, sessionId: string, event: SessionEvent): boolean;
}

/** "mute": the app turned its microphone off (the user, the AirPods, or the AirPods removed). */
export type SessionEvent = "mute" | "unmute";

export interface OpenSessionRequest {
  recoverFrom?: string;
  archiveVoice?: boolean;
  exportTarget?: ExportTarget;
  skillsDirectory?: string;
  settings?: VoiceSettings;
  /** The iPhone's WebRTC SDP offer. */
  sdpOffer: string;
  /** The device's IANA time zone ("Europe/Paris"), for "today"; null for the server's own. */
  timeZone: string | null;
}

export type OpenSessionResult =
  | { status: "busy" }
  | { status: "opened"; sessionId: string; sdpAnswer: string }
  /** No voice engine is configured (no OpenAI key). */
  | { status: "unavailable" }
  /** The engine refused or could not be reached. */
  | { status: "failed" }
  /** Today's voice sessions already cost the daily budget. */
  | { status: "budget_reached" };
