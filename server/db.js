const { DatabaseSync } = require("node:sqlite");
const { getDataDir, getReportRetentionMs } = require("./env");

const REVIEW_FOLLOW_UP_MS = 60_000;

let dbInstance = null;

function getDb() {
  if (dbInstance) return dbInstance;

  const { dbPath } = getDataDir();
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS rooms (
      id TEXT PRIMARY KEY,
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER,
      language TEXT NOT NULL DEFAULT 'python',
      code_snapshot TEXT NOT NULL DEFAULT '',
      yjs_state TEXT
    );

    CREATE TABLE IF NOT EXISTS active_participants (
      socket_id TEXT PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      name TEXT NOT NULL,
      joined_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS execution_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      ran_by TEXT NOT NULL,
      language TEXT NOT NULL,
      status_description TEXT NOT NULL,
      exit_code INTEGER,
      time_sec TEXT,
      memory_kb INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS integrity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      participant_name TEXT NOT NULL,
      event_type TEXT NOT NULL,
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS report_activity (
      id INTEGER PRIMARY KEY,
      room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
      participant_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('window', 'edit', 'run')),
      created_at INTEGER NOT NULL,
      event_id INTEGER REFERENCES integrity_events(id) ON DELETE CASCADE,
      line_ranges TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_report_activity_room ON report_activity(room_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_report_activity_windows
      ON report_activity(room_id, participant_id, created_at) WHERE kind = 'window';

    CREATE TRIGGER IF NOT EXISTS create_report_activity_window
    AFTER INSERT ON integrity_events
    WHEN NEW.event_type = 'alt_tab'
      OR (NEW.event_type = 'focus_state' AND json_extract(NEW.metadata, '$.state') = 'away')
      OR (NEW.event_type = 'copy_paste' AND json_extract(NEW.metadata, '$.action') = 'paste')
    BEGIN
      INSERT INTO report_activity (room_id, participant_id, kind, created_at, event_id)
      VALUES (NEW.room_id, NEW.participant_id, 'window', CAST(ROUND(unixepoch('subsec') * 1000) AS INTEGER), NEW.id);
    END;

    CREATE TABLE IF NOT EXISTS rate_limits (
      key TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL,
      locked_until INTEGER NOT NULL DEFAULT 0
    );

    CREATE INDEX IF NOT EXISTS idx_rooms_expires ON rooms(expires_at);
    CREATE INDEX IF NOT EXISTS idx_participants_room ON active_participants(room_id);
    CREATE INDEX IF NOT EXISTS idx_exec_room ON execution_logs(room_id);
    CREATE INDEX IF NOT EXISTS idx_integrity_room ON integrity_events(room_id, created_at);
  `);

  dbInstance = db;
  return db;
}

function createRoom({ id, passwordHash, expiresAt, language = "python" }) {
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `INSERT INTO rooms (id, password_hash, status, created_at, expires_at, language, code_snapshot)
     VALUES (?, ?, 'active', ?, ?, ?, '')`,
  ).run(id, passwordHash, now, expiresAt, language);
  return getRoomById(id);
}

function getRoomById(roomId) {
  const db = getDb();
  const row = db
    .prepare(
      `SELECT id, password_hash, status, created_at, expires_at, ended_at, language, code_snapshot, yjs_state
       FROM rooms WHERE id = ?`,
    )
    .get(roomId);

  if (!row) return null;

  if (row.status === "active" && row.expires_at <= Date.now()) {
    db.prepare(
      `UPDATE rooms SET status = 'expired', ended_at = COALESCE(ended_at, ?) WHERE id = ? AND status = 'active'`,
    ).run(row.expires_at, roomId);
    row.status = "expired";
    row.ended_at = row.ended_at || row.expires_at;
  }

  return row;
}

function saveRoomYjsState(roomId, { yjsStateBase64, codeSnapshot, language }) {
  const db = getDb();
  db.prepare(
    `UPDATE rooms
     SET yjs_state = COALESCE(?, yjs_state),
         code_snapshot = COALESCE(?, code_snapshot),
         language = COALESCE(?, language)
     WHERE id = ?`,
  ).run(yjsStateBase64 ?? null, codeSnapshot ?? null, language ?? null, roomId);
}

function endRoom(roomId, { codeSnapshot, language, yjsStateBase64 } = {}) {
  const db = getDb();
  const now = Date.now();
  db.prepare(
    `UPDATE rooms
     SET status = 'ended',
         ended_at = COALESCE(ended_at, ?),
         code_snapshot = COALESCE(?, code_snapshot),
         language = COALESCE(?, language),
         yjs_state = COALESCE(?, yjs_state)
     WHERE id = ?`,
  ).run(
    now,
    codeSnapshot ?? null,
    language ?? null,
    yjsStateBase64 ?? null,
    roomId,
  );
  db.prepare(`DELETE FROM active_participants WHERE room_id = ?`).run(roomId);
  return getRoomById(roomId);
}

function getActiveParticipantCount(roomId) {
  const db = getDb();
  const row = db
    .prepare(`SELECT COUNT(*) AS count FROM active_participants WHERE room_id = ?`)
    .get(roomId);
  return Number(row?.count || 0);
}

function registerActiveParticipant({ socketId, roomId, participantId, name }) {
  const db = getDb();
  db.prepare(
    `INSERT OR REPLACE INTO active_participants (socket_id, room_id, participant_id, name, joined_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(socketId, roomId, participantId, name, Date.now());
}

function unregisterActiveParticipant(socketId) {
  const db = getDb();
  db.prepare(`DELETE FROM active_participants WHERE socket_id = ?`).run(socketId);
}

function clearAllActiveParticipants() {
  const db = getDb();
  db.prepare(`DELETE FROM active_participants`).run();
}

function logExecution({
  roomId,
  ranBy,
  language,
  statusDescription,
  exitCode,
  timeSec,
  memoryKb,
}) {
  const db = getDb();
  db.prepare(
    `INSERT INTO execution_logs (room_id, ran_by, language, status_description, exit_code, time_sec, memory_kb, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    roomId,
    ranBy,
    language,
    statusDescription,
    exitCode ?? null,
    timeSec ?? null,
    memoryKb ?? null,
    Date.now(),
  );
}

const VALID_INTEGRITY_EVENT_TYPES = new Set([
  "alt_tab",
  "focus_state",
  "fullscreen_exit",
  "fullscreen_enter",
  "fullscreen_exit_duration",
  "copy_paste",
]);

const MAX_CLIPBOARD_TEXT_LEN = 4000;

function sanitizeIntegrityMetadata(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const clean = {};
  for (const [key, value] of Object.entries(raw).slice(0, 12)) {
    const safeKey = String(key).slice(0, 40);
    if (typeof value === "string") {
      const limit = safeKey === "text" ? MAX_CLIPBOARD_TEXT_LEN : 120;
      clean[safeKey] = value.slice(0, limit);
    } else if (typeof value === "number" && Number.isFinite(value)) {
      clean[safeKey] = value;
    } else if (typeof value === "boolean") {
      clean[safeKey] = value;
    }
  }
  return clean;
}

function logIntegrityEvent({
  roomId,
  participantId,
  participantName,
  eventType,
  metadata = {},
  createdAt,
}) {
  if (!VALID_INTEGRITY_EVENT_TYPES.has(eventType)) {
    throw new Error(`Unsupported integrity event type: ${eventType}`);
  }

  const db = getDb();
  const safeMeta = sanitizeIntegrityMetadata(metadata);
  const ts =
    typeof createdAt === "number" && Number.isFinite(createdAt)
      ? Math.min(Date.now() + 5000, Math.max(0, Math.floor(createdAt)))
      : Date.now();
  const safeName = String(participantName || "Guest").trim().slice(0, 60) || "Guest";
  const safeParticipantId = String(participantId || "unknown").slice(0, 80);

  const info = db
    .prepare(
      `INSERT INTO integrity_events (room_id, participant_id, participant_name, event_type, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      roomId,
      safeParticipantId,
      safeName,
      eventType,
      JSON.stringify(safeMeta),
      ts,
    );

  return {
    id: Number(info.lastInsertRowid),
    roomId,
    participantId: safeParticipantId,
    participantName: safeName,
    eventType,
    metadata: safeMeta,
    createdAt: ts,
  };
}

function getIntegrityEvents(roomId) {
  const db = getDb();
  const rows = db
    .prepare(
      `SELECT id, room_id, participant_id, participant_name, event_type, metadata, created_at
       FROM integrity_events
       WHERE room_id = ?
       ORDER BY created_at ASC, id ASC`,
    )
    .all(roomId);

  return rows.map((row) => {
    let parsedMeta = {};
    try {
      parsedMeta = JSON.parse(row.metadata || "{}");
    } catch {
      parsedMeta = {};
    }
    return {
      id: Number(row.id),
      roomId: row.room_id,
      participantId: row.participant_id,
      participantName: row.participant_name,
      eventType: row.event_type,
      metadata: sanitizeIntegrityMetadata(parsedMeta),
      createdAt: Number(row.created_at),
    };
  });
}

function hasReportActivityWindow(roomId, participantId, timestamp) {
  return Boolean(getDb().prepare(
    `SELECT 1 FROM report_activity
     WHERE room_id = ? AND participant_id = ? AND kind = 'window'
       AND created_at BETWEEN ? AND ? LIMIT 1`,
  ).get(roomId, participantId, timestamp - REVIEW_FOLLOW_UP_MS, timestamp));
}

function saveReportActivity(roomId, participantId, kind, timestamp, lineRanges) {
  getDb().prepare(
    `INSERT INTO report_activity (room_id, participant_id, kind, created_at, line_ranges)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(roomId, participantId, kind, timestamp, lineRanges ? JSON.stringify(lineRanges) : null);
}

function getReportActivity(roomId) {
  return getDb().prepare(
    `SELECT id, participant_id AS participantId, kind, created_at AS timestamp,
       event_id AS eventId, line_ranges AS lineRanges
     FROM report_activity WHERE room_id = ? ORDER BY created_at, id`,
  ).all(roomId);
}

function createEmptyCounters() {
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

function getIntegritySummary(roomId) {
  const events = getIntegrityEvents(roomId);
  const totals = createEmptyCounters();
  let totalDurationMs = 0;
  const byParticipantMap = new Map();

  for (const event of events) {
    let entry = byParticipantMap.get(event.participantId);
    if (!entry) {
      entry = {
        participantId: event.participantId,
        participantName: event.participantName,
        ...createEmptyCounters(),
        _durationMs: 0,
        lastEventAt: null,
      };
      byParticipantMap.set(event.participantId, entry);
    } else if (event.participantName) {
      entry.participantName = event.participantName;
    }

    entry.lastEventAt = event.createdAt;

    if (event.eventType === "alt_tab") {
      totals.altTabCount += 1;
      entry.altTabCount += 1;
    } else if (event.eventType === "fullscreen_exit") {
      totals.fullscreenExitCount += 1;
      entry.fullscreenExitCount += 1;
    } else if (event.eventType === "fullscreen_exit_duration") {
      const durationMs =
        typeof event.metadata?.durationMs === "number" &&
        event.metadata.durationMs > 0
          ? event.metadata.durationMs
          : 0;
      totalDurationMs += durationMs;
      entry._durationMs += durationMs;
    } else if (event.eventType === "copy_paste") {
      totals.copyPasteCount += 1;
      entry.copyPasteCount += 1;
      const action = event.metadata?.action;
      if (action === "copy") {
        totals.copyCount += 1;
        entry.copyCount += 1;
      } else if (action === "cut") {
        totals.cutCount += 1;
        entry.cutCount += 1;
      } else if (action === "paste") {
        totals.pasteCount += 1;
        entry.pasteCount += 1;
      }
    }
  }

  totals.fullscreenExitSeconds = Math.floor(totalDurationMs / 1000);
  const byParticipant = Array.from(byParticipantMap.values()).map((entry) => {
    const { _durationMs, ...rest } = entry;
    return {
      ...rest,
      fullscreenExitSeconds: Math.floor(_durationMs / 1000),
    };
  });

  return {
    totals,
    byParticipant,
    events,
  };
}

function cleanupExpiredRooms() {
  const db = getDb();
  const now = Date.now();
  const retentionMs = getReportRetentionMs();

  const expiredRows = db
    .prepare(`SELECT id FROM rooms WHERE status = 'active' AND expires_at <= ?`)
    .all(now);

  if (expiredRows.length > 0) {
    db.prepare(
      `UPDATE rooms SET status = 'expired', ended_at = COALESCE(ended_at, expires_at)
       WHERE status = 'active' AND expires_at <= ?`,
    ).run(now);
    for (const row of expiredRows) {
      db.prepare(`DELETE FROM active_participants WHERE room_id = ?`).run(row.id);
    }
  }

  const purgeCutoff = now - retentionMs;
  db.prepare(
    `DELETE FROM rooms WHERE status IN ('ended', 'expired') AND COALESCE(ended_at, expires_at) <= ?`,
  ).run(purgeCutoff);
  db.prepare(`DELETE FROM rate_limits WHERE reset_at <= ? AND locked_until <= ?`).run(
    now,
    now,
  );

  return expiredRows.map((row) => row.id);
}

module.exports = {
  getDb,
  createRoom,
  getRoomById,
  saveRoomYjsState,
  endRoom,
  getActiveParticipantCount,
  registerActiveParticipant,
  unregisterActiveParticipant,
  clearAllActiveParticipants,
  logExecution,
  logIntegrityEvent,
  getIntegrityEvents,
  getIntegritySummary,
  REVIEW_FOLLOW_UP_MS,
  hasReportActivityWindow,
  saveReportActivity,
  getReportActivity,
  VALID_INTEGRITY_EVENT_TYPES,
  cleanupExpiredRooms,
};
