import { reportStore } from "./mongo-report-store";
import { createHmac } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import jwt from "jsonwebtoken";
import type { RoomTokenPayload } from "@/server/auth";
import { getDb, getIntegrityEvents, type RoomRow } from "@/server/db";
import { getJwtSecret, getReportRetentionMs } from "@/server/env";
import { createReportFollowUpReader } from "@/server/report-activity";
import type { ParticipantRole } from "@/types/integrity";
import type { SessionReport } from "@/types/session-report";

type ReportRoom = Pick<RoomRow, "id" | "status" | "created_at" | "expires_at" | "ended_at" | "language" | "code_snapshot">;
type ReportInterviewer = Pick<RoomTokenPayload, "roomId" | "participantId" | "name">;
type ReportParticipant = SessionReport["participants"][number];

const REPORT_AUDIENCE = "interview-room-report";
const LARGE_PASTE_CHARS = 80;
const LARGE_PASTE_LINES = 4;

function reportSigningKey() {
  return createHmac("sha256", getJwtSecret()).update(REPORT_AUDIENCE).digest();
}

export function signReportToken(auth: ReportInterviewer, expiresAt: number) {
  return jwt.sign(
    { roomId: auth.roomId, participantId: auth.participantId, name: auth.name, exp: Math.ceil(expiresAt / 1000) },
    reportSigningKey(),
    { algorithm: "HS256", audience: REPORT_AUDIENCE },
  );
}

export function verifyReportToken(token: string | null): ReportInterviewer | null {
  if (!token) return null;
  try {
    const payload = jwt.verify(token, reportSigningKey(), { algorithms: ["HS256"], audience: REPORT_AUDIENCE });
    if (
      typeof payload === "object" &&
      typeof payload.exp === "number" &&
      typeof payload.roomId === "string" &&
      typeof payload.participantId === "string" &&
      typeof payload.name === "string"
    ) {
      return { roomId: payload.roomId, participantId: payload.participantId, name: payload.name };
    }
  } catch {
    return null;
  }
  return null;
}

export function getReportRoom(roomId: string, now: number) {
  const db = getDb() as DatabaseSync;
  const room = db.prepare(
    `SELECT id, status, created_at, expires_at, ended_at, language, code_snapshot
     FROM rooms WHERE id = ?`,
  ).get(roomId) as ReportRoom | undefined;
  if (!room) return null;

  const status = room.status === "active" && room.expires_at <= now ? "expired" : room.status;
  const endedAt = status === "active" ? null : (room.ended_at ?? room.expires_at);
  const availableUntil = (endedAt ?? room.expires_at) + getReportRetentionMs();
  return { ...room, status, endedAt, availableUntil };
}

function getRosterDb() {
  const db = getDb() as DatabaseSync;
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_participants (
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL,
      PRIMARY KEY (room_id, participant_id)
    )
  `);
  return db;
}

export function registerReportParticipant(auth: RoomTokenPayload, now: number) {
  const db = getRosterDb();
  db.prepare(
    `INSERT INTO report_participants (room_id, participant_id, name, role)
     SELECT id, ?, ?, ? FROM rooms WHERE id = ? AND status = 'active' AND expires_at > ?
     ON CONFLICT (room_id, participant_id) DO NOTHING`,
  ).run(auth.participantId, auth.name, auth.role, auth.roomId, now);
}

function readMeasuredInteger(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export async function buildSessionReport(
  room: ReportRoom & { status: "ended" | "expired"; endedAt: number; availableUntil: number },
  interviewer: ReportInterviewer,
): Promise<SessionReport> {
  const db = getRosterDb();
  const roster = db.prepare(
    `SELECT participant_id AS id, name, role FROM report_participants
     WHERE room_id = ? ORDER BY role DESC, name, participant_id`,
  ).all(room.id) as Array<{ id: string; name: string; role: ParticipantRole }>;
  const store = await reportStore();
  const [members, runGroups] = store ? await Promise.all([
    store.members.find({ roomId: room.id }).sort({ name: 1, participantId: 1 }).toArray(),
    store.runs.aggregate<{ _id: string; count: number; names: string[] }>([
      { $match: { roomId: room.id } },
      { $group: { _id: "$statusDescription", count: { $sum: 1 }, names: { $addToSet: "$ranBy" } } },
    ]).toArray(),
  ]) : [[], []];
  for (const member of members) roster.push({ id: member.participantId, name: member.name, role: member.role });
  const participants = new Map<string, ReportParticipant>();
  participants.set(interviewer.participantId, { id: interviewer.participantId, name: interviewer.name, role: "interviewer" });
  for (const participant of roster) participants.set(participant.id, participant);

  const readFollowUp = createReportFollowUpReader(room.id, room.endedAt);
  const trackedParticipants = new Set<string>();
  const legacyFocusLosses = new Map<string, number>();
  const awaySince = new Map<string, number>();
  const trackingSince = new Map<string, number>();
  let focusTrackedMs = 0;
  let measuredFocusLosses = 0;
  let totalUnfocusedMs = 0;
  let longestUnfocusedMs = 0;

  function recordFocusDuration(start: number, end: number) {
    const duration = Math.max(0, end - start);
    totalUnfocusedMs += duration;
    longestUnfocusedMs = Math.max(longestUnfocusedMs, duration);
    return duration;
  }

  const integrity: SessionReport["integrity"] = {
    tabWindowSwitches: 0,
    altTabAttempts: 0,
    totalUnfocusedMs: null,
    longestUnfocusedMs: null,
    focusTrackedMs: null,
    unfocusedPercent: null,
    totalOutsideFullscreenMs: 0,
    longestOutsideFullscreenMs: 0,
    largePasteCount: 0,
    largestPasteChars: null,
    timeline: [],
  };
  for (const event of getIntegrityEvents(room.id)) {
    if (!participants.has(event.participantId)) {
      participants.set(event.participantId, { id: event.participantId, name: event.participantName, role: "interviewee" });
    }
    const { metadata, eventType, participantId } = event;
    const focusState = eventType === "focus_state" && (
      metadata.state === "away" || metadata.state === "focused" || metadata.state === "stopped"
    ) ? metadata.state : null;
    let focusDurationMs = null;
    if (focusState && event.createdAt <= room.endedAt) {
      trackedParticipants.add(participantId);
      const timestamp = Math.max(room.created_at, event.createdAt);
      const trackingStart = trackingSince.get(participantId);
      if (focusState === "stopped") {
        if (trackingStart !== undefined) {
          focusTrackedMs += timestamp - trackingStart;
          trackingSince.delete(participantId);
        }
      } else if (trackingStart === undefined) {
        trackingSince.set(participantId, timestamp);
      }
      const awayStart = awaySince.get(participantId);
      if (focusState === "away" && awayStart === undefined) {
        awaySince.set(participantId, timestamp);
        measuredFocusLosses++;
      } else if (focusState !== "away" && awayStart !== undefined) {
        focusDurationMs = recordFocusDuration(awayStart, timestamp);
        awaySince.delete(participantId);
      }
    }
    const reason = eventType === "alt_tab" && (
      metadata.reason === "blur" || metadata.reason === "visibilitychange" || metadata.reason === "shortcut"
    ) ? metadata.reason : null;
    if (reason === "blur" || reason === "visibilitychange") {
      legacyFocusLosses.set(participantId, (legacyFocusLosses.get(participantId) ?? 0) + 1);
    }
    if (reason === "shortcut") integrity.altTabAttempts++;

    const durationMs = eventType === "fullscreen_exit_duration" ? readMeasuredInteger(metadata.durationMs) : null;
    if (durationMs !== null) {
      integrity.totalOutsideFullscreenMs += durationMs;
      integrity.longestOutsideFullscreenMs = Math.max(integrity.longestOutsideFullscreenMs, durationMs);
    }

    const action = eventType === "copy_paste" && (
      metadata.action === "copy" || metadata.action === "cut" || metadata.action === "paste"
    ) ? metadata.action : null;
    const characterCount = action
      ? readMeasuredInteger(metadata.textLength) ?? readMeasuredInteger(metadata.pastedLength)
      : null;
    if (action === "paste") {
      const lines = typeof metadata.text === "string" ? metadata.text.split(/\r\n|\r|\n/).length : 0;
      if ((characterCount ?? 0) >= LARGE_PASTE_CHARS || lines >= LARGE_PASTE_LINES) integrity.largePasteCount++;
      if (characterCount !== null && characterCount > 0) {
        integrity.largestPasteChars = Math.max(integrity.largestPasteChars ?? 0, characterCount);
      }
    }

    integrity.timeline.push({
      id: event.id, participantName: event.participantName, eventType, createdAt: event.createdAt,
      reason, focusState, action, characterCount, durationMs: focusDurationMs ?? durationMs,
      followUp: readFollowUp(event),
    });
  }

  for (const start of awaySince.values()) recordFocusDuration(start, room.endedAt);
  for (const start of trackingSince.values()) focusTrackedMs += room.endedAt - start;
  if (focusTrackedMs > 0) {
    integrity.focusTrackedMs = focusTrackedMs;
    integrity.unfocusedPercent = 100 * totalUnfocusedMs / focusTrackedMs;
  }
  integrity.tabWindowSwitches = measuredFocusLosses;
  for (const [participantId, count] of legacyFocusLosses) {
    if (!trackedParticipants.has(participantId)) integrity.tabWindowSwitches += count;
  }
  if (trackedParticipants.size > 0) {
    integrity.totalUnfocusedMs = totalUnfocusedMs;
    integrity.longestUnfocusedMs = longestUnfocusedMs;
  }

  const statuses = db.prepare(
    `SELECT status_description AS status, COUNT(*) AS count FROM execution_logs
     WHERE room_id = ? GROUP BY status_description ORDER BY count DESC, status`,
  ).all(room.id) as Array<{ status: string; count: number }>;

  // Older rooms may only identify a participant by name in an execution log.
  const knownNames = new Set(Array.from(participants.values(), (participant) => participant.name));
  const runnerNames = db.prepare(
    "SELECT DISTINCT ran_by AS name FROM execution_logs WHERE room_id = ? ORDER BY name",
  ).all(room.id) as Array<{ name: string }>;
  for (const group of runGroups) {
    const previous = statuses.find(entry => entry.status === group._id);
    if (previous) previous.count += group.count;
    else statuses.push({ status: group._id, count: group.count });
    for (const name of group.names) runnerNames.push({ name });
  }
  statuses.sort((a, b) => b.count - a.count || a.status.localeCompare(b.status));
  const reportParticipants = Array.from(participants.values());
  for (const { name } of runnerNames) {
    if (!knownNames.has(name)) {
      reportParticipants.push({ id: null, name, role: null });
      knownNames.add(name);
    }
  }

  return {
    roomId: room.id,
    status: room.status,
    startedAt: room.created_at,
    endedAt: room.endedAt,
    durationMs: Math.max(0, room.endedAt - room.created_at),
    availableUntil: room.availableUntil,
    participants: reportParticipants,
    language: room.language,
    codeSnapshot: room.code_snapshot,
    integrity,
    execution: { runCount: statuses.reduce((total, entry) => total + entry.count, 0), statuses },
  };
}
