// Run with the app stopped. SQLite is opened read-only; existing MongoDB records win on retry.
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const { getDb } = require("../server/db");
const { loadEnv, getReportRetentionMs } = require("../server/env");

async function migrate() {
  loadEnv();
  const filename = process.argv[2] || process.env.DATABASE_PATH || path.join("data", "interview-room.db");
  const source = new DatabaseSync(filename, { readOnly: true });
  source.exec("BEGIN");
  const tables = new Set(source.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
  function rows(table) {
    return tables.has(table) ? source.prepare("SELECT * FROM " + table).iterate() : [];
  }

  try {
    const db = await getDb();
    const counts = new Map();
    async function copy(collection, filter, fields) {
      await db.collection(collection).updateOne(filter, { $setOnInsert: fields }, { upsert: true });
      counts.set(collection, (counts.get(collection) || 0) + 1);
    }
    for (const user of rows("users")) {
      const record = { id: user.id, email: user.email };
      if (user.password_hash) Object.assign(record, { username: user.username, usernameKey: user.username.toLowerCase(),
        credentialEmail: user.email.toLowerCase(), password_hash: user.password_hash });
      if (user.google_subject) record.google_subject = user.google_subject;
      await copy("users", { id: user.id }, record);
    }

    const histories = new Map(Array.from(rows("interview_history"), row => [row.room_id, row]));
    const expiry = new Map();
    for (const room of rows("rooms")) {
      const history = histories.get(room.id);
      if (history) {
        room.interviewer_id = history.interviewer_id;
        room.interviewee_id = history.interviewee_id;
        histories.delete(room.id);
      }
      expiry.set(room.id, new Date((room.ended_at ?? room.expires_at) + getReportRetentionMs()));
      await copy("rooms", { id: room.id }, room);
    }
    for (const { room_id: id, ...summary } of histories.values())
      await copy("rooms", { id }, { id, ...summary, archived: true });

    const windows = new Map();
    let maxId = 0;
    for (const row of rows("report_activity")) {
      maxId = Math.max(maxId, row.id);
      if (row.kind === "window") {
        windows.set(row.event_id, row);
      } else {
        await copy("report_activity", { _id: "sqlite:" + row.room_id + ":" + row.id }, {
          id: row.id, roomId: row.room_id, participantId: row.participant_id, kind: row.kind,
          timestamp: row.created_at, eventId: null, lineRanges: row.line_ranges,
        });
      }
    }
    for (const row of rows("integrity_events")) {
      maxId = Math.max(maxId, row.id);
      const window = windows.get(row.id);
      await copy("integrity_events", { _id: "sqlite:" + row.room_id + ":" + row.id }, {
        id: row.id, roomId: row.room_id, participantId: row.participant_id, participantName: row.participant_name,
        eventType: row.event_type, metadata: JSON.parse(row.metadata), createdAt: row.created_at,
        ...(window ? { windowId: window.id, windowAt: window.created_at } : {}),
      });
    }
    await db.collection("counters").updateOne({ _id: "activity" }, { $max: { value: maxId } }, { upsert: true });

    for (const row of rows("execution_logs")) {
      await copy("execution_logs", { _id: "sqlite:" + row.room_id + ":" + row.id }, {
        roomId: row.room_id, ranBy: row.ran_by, language: row.language, statusDescription: row.status_description,
        exitCode: row.exit_code, timeSec: row.time_sec, memoryKb: row.memory_kb,
        createdAt: new Date(row.created_at), expiresAt: expiry.get(row.room_id),
      });
    }
    for (const row of rows("report_participants")) {
      await copy("report_participants", { roomId: row.room_id, participantId: row.participant_id }, {
        name: row.name, role: row.role, expiresAt: expiry.get(row.room_id),
      });
    }
    for (const row of rows("rate_limits")) {
      const expiresAt = Math.max(row.reset_at, row.locked_until);
      if (expiresAt > Date.now()) await copy("rate_limits", { _id: row.key }, {
        count: row.count, reset_at: row.reset_at, locked_until: row.locked_until, expiresAt: new Date(expiresAt),
      });
    }
    console.log("Migration verified by acknowledged upserts:", Object.fromEntries(counts));
  } finally {
    source.close();
  }
}

migrate().then(() => process.exit(0)).catch(error => { console.error("Migration failed:", error.message); process.exit(1); });
