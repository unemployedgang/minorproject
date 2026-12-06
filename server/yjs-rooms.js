const Y = require("yjs");
const syncProtocol = require("y-protocols/sync");
const awarenessProtocol = require("y-protocols/awareness");
const encoding = require("lib0/encoding");
const decoding = require("lib0/decoding");
const { hasReportActivityWindow, saveReportActivity, saveRoomYjsState } = require("./db");

const rooms = new Map();
const pendingWrites = new Map();

function toUint8Array(payload) {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (Buffer.isBuffer(payload)) return new Uint8Array(payload);
  if (ArrayBuffer.isView(payload)) {
    return new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength);
  }
  return null;
}

function getRoomSnapshot(room) {
  const state = Y.encodeStateAsUpdate(room.doc);
  const yjsStateBase64 = Buffer.from(state).toString("base64");
  const codeSnapshot = room.doc.getText("code").toString();
  const lang = room.doc.getMap("roomState").get("language");
  const language = typeof lang === "string" && lang ? lang : "python";
  return { yjsStateBase64, codeSnapshot, language };
}

function persistRoomNow(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  if (room.persistTimer) {
    clearTimeout(room.persistTimer);
    room.persistTimer = null;
  }
  const snapshot = getRoomSnapshot(room);
  const write = (pendingWrites.get(roomId) || Promise.resolve()).then(() => saveRoomYjsState(roomId, snapshot))
    .catch(error => console.error("Could not persist room snapshot:", error))
    .finally(() => { if (pendingWrites.get(roomId) === write) pendingWrites.delete(roomId); });
  pendingWrites.set(roomId, write);
  return snapshot;
}

function schedulePersist(roomId, room) {
  if (room.persistTimer) return;
  room.persistTimer = setTimeout(() => {
    room.persistTimer = null;
    persistRoomNow(roomId);
  }, 1000);
}

function getOrCreateRoom(roomId, io, dbRow) {
  let room = rooms.get(roomId);
  if (room) return room;

  const doc = new Y.Doc();
  if (dbRow?.yjs_state) {
    try {
      const savedBytes = Buffer.from(dbRow.yjs_state, "base64");
      if (savedBytes.byteLength > 0) {
        Y.applyUpdate(doc, new Uint8Array(savedBytes), "db-hydrate");
      }
    } catch (err) {
      console.error(`Failed to hydrate Yjs state for room ${roomId}:`, err);
    }
  }

  const awareness = new awarenessProtocol.Awareness(doc);
  const socketClientIds = new Map();

  awareness.setLocalState(null);

  room = {
    doc,
    awareness,
    socketClientIds,
    lastExecution: null,
    persistTimer: null,
  };

  doc.on("update", (update, origin) => {
    if (origin === "db-hydrate") return;

    const encoder = encoding.createEncoder();
    syncProtocol.writeUpdate(encoder, update);
    const message = encoding.toUint8Array(encoder);

    if (typeof origin === "string" && origin) {
      io.to(roomId).except(origin).emit("yjs:sync", message);
    } else {
      io.to(roomId).emit("yjs:sync", message);
    }

    schedulePersist(roomId, room);
  });

  awareness.on("update", ({ added, updated, removed }, origin) => {
    const changedClients = added.concat(updated, removed);
    if (changedClients.length === 0) return;

    if (typeof origin === "string" && origin) {
      let controlled = socketClientIds.get(origin);
      if (!controlled) {
        controlled = new Set();
        socketClientIds.set(origin, controlled);
      }
      for (const id of added) controlled.add(id);
      for (const id of removed) controlled.delete(id);
    }

    const encoded = awarenessProtocol.encodeAwarenessUpdate(awareness, changedClients);
    if (typeof origin === "string" && origin) {
      io.to(roomId).except(origin).emit("yjs:awareness", encoded);
    } else {
      io.to(roomId).emit("yjs:awareness", encoded);
    }
  });

  rooms.set(roomId, room);
  return room;
}

function syncSocketOnJoin(roomId, socket, io) {
  const room = rooms.get(roomId);
  if (!room) return;
  room.socketClientIds.set(socket.id, new Set());

  const syncEncoder = encoding.createEncoder();
  syncProtocol.writeSyncStep1(syncEncoder, room.doc);
  socket.emit("yjs:sync", encoding.toUint8Array(syncEncoder));

  const awarenessStates = room.awareness.getStates();
  if (awarenessStates.size > 0) {
    const awarenessUpdate = awarenessProtocol.encodeAwarenessUpdate(
      room.awareness,
      Array.from(awarenessStates.keys()),
    );
    socket.emit("yjs:awareness", awarenessUpdate);
  }

  return room;
}

function getChangedLineRanges(previousCode, delta) {
  const ranges = [];
  let offset = 0;
  let line = 1;
  let startLine = 1;
  let removedLines = 0;
  let insertedLines = 0;
  let changed = false;

  function advance(length) {
    const end = offset + length;
    let next = previousCode.indexOf("\n", offset);
    let count = 0;
    while (next !== -1 && next < end) {
      count++;
      next = previousCode.indexOf("\n", next + 1);
    }
    offset = end;
    line += count;
    return count;
  }

  function finishChange() {
    if (!changed) return;
    ranges.push([startLine, startLine + Math.max(removedLines, insertedLines)]);
    removedLines = 0;
    insertedLines = 0;
    changed = false;
  }

  for (const operation of delta) {
    if (operation.retain !== undefined) {
      finishChange();
      advance(operation.retain);
    } else if (operation.delete !== undefined || typeof operation.insert === "string") {
      if (!changed) startLine = line;
      changed = true;
      if (operation.delete !== undefined) removedLines += advance(operation.delete);
      if (typeof operation.insert === "string") {
        for (const char of operation.insert) if (char === "\n") insertedLines++;
      }
    }
  }
  finishChange();
  return ranges;
}

function handleSyncMessage(roomId, socket, payload, io) {
  const bytes = toUint8Array(payload);
  if (!bytes || bytes.byteLength === 0) return;

  const room = rooms.get(roomId);
  if (!room) return;
  const decoder = decoding.createDecoder(bytes);
  const encoder = encoding.createEncoder();
  const auth = socket.data.auth;
  const timestamp = Date.now();
  const trackActivity = auth?.role === "interviewee" && decoding.peekVarUint(decoder) === syncProtocol.messageYjsUpdate;
  const code = trackActivity ? room.doc.getText("code") : null;
  const previousCode = code?.toString() ?? "";
  const observeEdit = (event, transaction) => {
    // Initialization and language template replacements update roomState in the same transaction.
    if (transaction.changed.has(room.doc.getMap("roomState"))) return;
    try {
      const ranges = getChangedLineRanges(previousCode, event.delta);
      if (ranges.length) {
        hasReportActivityWindow(roomId, auth.participantId, timestamp)
          .then(active => active && saveReportActivity(roomId, auth.participantId, "edit", timestamp, ranges))
          .catch(error => console.error("Could not persist report edit activity:", error));
      }
    } catch (error) {
      console.error("Could not save report edit activity:", error);
    }
  };

  code?.observe(observeEdit);
  try {
    syncProtocol.readSyncMessage(decoder, encoder, room.doc, socket.id);
  } finally {
    code?.unobserve(observeEdit);
  }

  if (encoding.length(encoder) > 0) {
    socket.emit("yjs:sync", encoding.toUint8Array(encoder));
  }
}

function handleAwarenessMessage(roomId, socket, payload, io) {
  const bytes = toUint8Array(payload);
  if (!bytes || bytes.byteLength === 0) return;

  const room = rooms.get(roomId);
  if (!room) return;
  awarenessProtocol.applyAwarenessUpdate(room.awareness, bytes, socket.id);
}

function destroyRoom(roomId) {
  const room = rooms.get(roomId);
  if (!room) return null;
  const snapshot = persistRoomNow(roomId);
  room.awareness.destroy();
  room.doc.destroy();
  rooms.delete(roomId);
  return snapshot;
}

function removeSocketFromRoom(roomId, socketId, remainingCount) {
  const room = rooms.get(roomId);
  if (!room) return;

  const controlled = room.socketClientIds.get(socketId);
  room.socketClientIds.delete(socketId);

  if (controlled && controlled.size > 0) {
    awarenessProtocol.removeAwarenessStates(
      room.awareness,
      Array.from(controlled),
      null,
    );
  }

  if (remainingCount === 0) {
    destroyRoom(roomId);
  }
}

function setRoomLastExecution(roomId, result) {
  const room = rooms.get(roomId);
  if (room) {
    room.lastExecution = result;
  }
}

async function persistAllActiveRooms() {
  for (const roomId of rooms.keys()) {
    persistRoomNow(roomId);
  }
  await Promise.all(pendingWrites.values());
}

module.exports = {
  getOrCreateRoom,
  waitForSnapshot: roomId => pendingWrites.get(roomId),
  syncSocketOnJoin,
  handleSyncMessage,
  handleAwarenessMessage,
  removeSocketFromRoom,
  destroyRoom,
  setRoomLastExecution,
  persistAllActiveRooms,
};
