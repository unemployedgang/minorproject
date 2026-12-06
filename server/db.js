const { MongoClient } = require("mongodb");
const { loadEnv, getReportRetentionMs } = require("./env");

const REVIEW_FOLLOW_UP_MS = 60_000;
let connection;
async function connect() {
  loadEnv();
  const client = new MongoClient(process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/interview_room", { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const db = client.db();
    const users = db.collection("users");
    const rooms = db.collection("rooms");
    await Promise.all([
      users.createIndex({ id: 1 }, { unique: true }),
      users.createIndex({ usernameKey: 1 }, { unique: true, sparse: true }),
      users.createIndex({ credentialEmail: 1 }, { unique: true, sparse: true }),
      users.createIndex({ google_subject: 1 }, { unique: true, sparse: true }),
      rooms.createIndex({ id: 1 }, { unique: true }),
      rooms.createIndex({ interviewer_id: 1, created_at: -1 }),
      rooms.createIndex({ interviewee_id: 1, created_at: -1 }),
      rooms.createIndex({ status: 1, expires_at: 1 }),
      db.collection("active_participants").createIndex({ roomId: 1, participantId: 1 }),
      db.collection("integrity_events").createIndex({ roomId: 1, createdAt: 1, id: 1 }),
      db.collection("report_activity").createIndex({ roomId: 1, timestamp: 1 }),
      db.collection("rate_limits").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
    return db;
  } catch (error) {
    await client.close();
    throw error;
  }
}

function getDb() {
  connection ??= connect().catch(error => { connection = undefined; throw error; });
  return connection;
}

async function createRoom({ interviewerId, id, passwordHash, expiresAt, language = "python" }) {
  const db = await getDb();
  const room = { id, interviewer_id: interviewerId, interviewee_id: null, password_hash: passwordHash,
    status: "active", created_at: Date.now(), expires_at: expiresAt, ended_at: null,
    language, code_snapshot: "", yjs_state: null };
  await db.collection("rooms").insertOne(room);
  return room;
}

async function getRoomById(id) {
  const db = await getDb();
  const room = await db.collection("rooms").findOne({ id, archived: { $ne: true } });
  if (room?.status === "active" && room.expires_at <= Date.now()) {
    room.status = "expired";
    room.ended_at = room.expires_at;
  }
  return room;
}

function snapshotFields({ codeSnapshot, language, yjsStateBase64 }) {
  const fields = {};
  if (codeSnapshot != null) fields.code_snapshot = codeSnapshot;
  if (language != null) fields.language = language;
  if (yjsStateBase64 != null) fields.yjs_state = yjsStateBase64;
  return fields;
}

async function saveRoomYjsState(id, snapshot) {
  const db = await getDb();
  await db.collection("rooms").updateOne({ id, status: "active" }, { $set: snapshotFields(snapshot) });
}

async function endRoom(id, snapshot = {}) {
  const db = await getDb();
  await db.collection("rooms").updateOne({ id, status: "active" }, {
    $set: { ...snapshotFields(snapshot), status: "ended", ended_at: Date.now() },
  });
  await db.collection("active_participants").deleteMany({ roomId: id });
  return getRoomById(id);
}

async function getActiveParticipantCount(roomId) {
  return (await getDb()).collection("active_participants").countDocuments({ roomId });
}

async function registerActiveParticipant({ socketId, roomId, participantId, name }) {
  await (await getDb()).collection("active_participants").updateOne({ _id: socketId }, {
    $set: { roomId, participantId, name, joined_at: Date.now() },
  }, { upsert: true });
}

async function unregisterActiveParticipant(socketId) {
  await (await getDb()).collection("active_participants").deleteOne({ _id: socketId });
}

async function clearAllActiveParticipants() {
  await (await getDb()).collection("active_participants").deleteMany({});
}

async function nextActivityId() {
  const db = await getDb();
  const counter = await db.collection("counters").findOneAndUpdate({ _id: "activity" },
    { $inc: { value: 1 } }, { upsert: true, returnDocument: "after" });
  return counter.value;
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

async function logIntegrityEvent({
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

  const db = await getDb();
  const safeMeta = sanitizeIntegrityMetadata(metadata);
  const ts =
    typeof createdAt === "number" && Number.isFinite(createdAt)
      ? Math.min(Date.now() + 5000, Math.max(0, Math.floor(createdAt)))
      : Date.now();
  const safeName = String(participantName || "Guest").trim().slice(0, 60) || "Guest";
  const safeParticipantId = String(participantId || "unknown").slice(0, 80);

  const event = { id: await nextActivityId(), roomId, participantId: safeParticipantId,
    participantName: safeName, eventType, metadata: safeMeta, createdAt: ts };
  const window = eventType === "alt_tab" || (eventType === "focus_state" && safeMeta.state === "away") ||
    (eventType === "copy_paste" && safeMeta.action === "paste");
  await db.collection("integrity_events").insertOne({ ...event, ...(window ? { windowAt: Date.now() } : {}) });
  return event;
}

async function getIntegrityEvents(roomId) {
  return (await getDb()).collection("integrity_events").find({ roomId }, { projection: { _id: 0, windowAt: 0 } })
    .sort({ createdAt: 1, id: 1 }).toArray();
}

async function hasReportActivityWindow(roomId, participantId, timestamp) {
  return Boolean(await (await getDb()).collection("integrity_events").findOne({
    roomId, participantId, windowAt: { $gte: timestamp - REVIEW_FOLLOW_UP_MS, $lte: timestamp },
  }, { projection: { _id: 1 } }));
}

async function saveReportActivity(roomId, participantId, kind, timestamp, lineRanges) {
  const db = await getDb();
  await db.collection("report_activity").insertOne({ id: await nextActivityId(), roomId, participantId, kind,
    timestamp, eventId: null, lineRanges: lineRanges ? JSON.stringify(lineRanges) : null });
}

async function getReportActivity(roomId) {
  const db = await getDb();
  const [events, actions] = await Promise.all([
    db.collection("integrity_events").find({ roomId, windowAt: { $exists: true } }).toArray(),
    db.collection("report_activity").find({ roomId }).sort({ timestamp: 1, id: 1 }).toArray(),
  ]);
  return actions.concat(events.map(e => ({ id: e.windowId ?? e.id, eventId: e.id, participantId: e.participantId,
    timestamp: e.windowAt, kind: "window", lineRanges: null })));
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

async function getIntegritySummary(roomId) {
  const events = await getIntegrityEvents(roomId);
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

async function cleanupExpiredRooms() {
  const db = await getDb();
  const rooms = db.collection("rooms");
  const now = Date.now();
  const expired = await rooms.find({ status: "active", expires_at: { $lte: now } }, { projection: { id: 1 } }).toArray();
  const ids = expired.map(r => r.id);
  if (ids.length) {
    await rooms.updateMany({ id: { $in: ids }, status: "active" }, [{ $set: { status: "expired", ended_at: "$expires_at" } }]);
    await db.collection("active_participants").deleteMany({ roomId: { $in: ids } });
  }
  const stale = rooms.find({ archived: { $ne: true }, ended_at: { $type: "number", $lte: now - getReportRetentionMs() } }, { projection: { id: 1, interviewer_id: 1 } });
  for await (const room of stale) {
    await Promise.all(["integrity_events", "report_activity", "report_participants", "execution_logs", "active_participants"]
      .map(name => db.collection(name).deleteMany({ roomId: room.id })));
    if (room.interviewer_id) {
      await rooms.updateOne({ id: room.id }, { $set: { archived: true }, $unset: { code_snapshot: "", yjs_state: "", password_hash: "" } });
    } else {
      await rooms.deleteOne({ id: room.id });
    }
  }
  return ids;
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
