export type ParticipantRole = "interviewer" | "interviewee";

export const INTEGRITY_EVENT_TYPES = [
  "alt_tab",
  "focus_state",
  "fullscreen_exit",
  "fullscreen_enter",
  "fullscreen_exit_duration",
  "copy_paste",
] as const;

export type IntegrityEventType = (typeof INTEGRITY_EVENT_TYPES)[number];

export interface IntegrityEventMetadata {
  reason?: string;
  action?: "copy" | "cut" | "paste";
  source?: "clipboard_event" | "shortcut" | "monaco";
  durationMs?: number;
  pastedLength?: number;
  text?: string;
  textLength?: number;
  truncated?: boolean;
  [key: string]: string | number | boolean | undefined;
}

export interface IntegrityEventPayload {
  eventType: IntegrityEventType;
  metadata?: IntegrityEventMetadata;
  timestamp?: number;
}

export interface IntegrityEventRecord {
  id: number;
  roomId: string;
  participantId: string;
  participantName: string;
  eventType: IntegrityEventType;
  metadata: IntegrityEventMetadata;
  createdAt: number;
}

export interface IntegrityCounters {
  altTabCount: number;
  fullscreenExitCount: number;
  fullscreenExitSeconds: number;
  copyPasteCount: number;
  copyCount: number;
  cutCount: number;
  pasteCount: number;
}

export interface ParticipantIntegritySummary extends IntegrityCounters {
  participantId: string;
  participantName: string;
  lastEventAt: number | null;
}

export interface RoomIntegritySummary {
  totals: IntegrityCounters;
  byParticipant: ParticipantIntegritySummary[];
  events: IntegrityEventRecord[];
}

export function createEmptyIntegrityCounters(): IntegrityCounters {
  return {
    altTabCount: 0,
    fullscreenExitCount: 0,
    fullscreenExitSeconds: 0,
    copyPasteCount: 0,
    copyCount: 0,
    cutCount: 0,
    pasteCount: 0,
  };
}
