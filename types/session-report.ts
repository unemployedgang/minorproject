import type { IntegrityEventType, ParticipantRole } from "@/types/integrity";

export interface ReportFollowUp {
  windowStartedAt: number;
  windowEndedAt: number;
  firstEditAt: number | null;
  distinctLinesChanged: number;
  nextRunAt: number | null;
}

export interface SessionReport {
  roomId: string;
  status: "ended" | "expired";
  startedAt: number;
  endedAt: number;
  durationMs: number;
  availableUntil: number;
  participants: Array<{ id: string | null; name: string; role: ParticipantRole | null }>;
  language: string;
  codeSnapshot: string;
  integrity: {
    tabWindowSwitches: number;
    altTabAttempts: number;
    totalUnfocusedMs: number | null;
    longestUnfocusedMs: number | null;
    focusTrackedMs: number | null;
    unfocusedPercent: number | null;
    totalOutsideFullscreenMs: number;
    longestOutsideFullscreenMs: number;
    largePasteCount: number;
    largestPasteChars: number | null;
    timeline: Array<{
      id: number;
      participantName: string;
      eventType: IntegrityEventType;
      createdAt: number;
      reason: string | null;
      focusState: "focused" | "away" | "stopped" | null;
      action: "copy" | "cut" | "paste" | null;
      characterCount: number | null;
      durationMs: number | null;
      followUp?: ReportFollowUp | null;
    }>;
  };
  execution: { runCount: number; statuses: Array<{ status: string; count: number }> };
}
