import { getDb } from "./db";
import type { RoomTokenPayload } from "./auth";
import { getReportRetentionMs } from "./env";

type Member = Pick<RoomTokenPayload, "roomId" | "participantId" | "name" | "role">;
type Run = { roomId: string; ranBy: string; language: string; statusDescription: string;
  exitCode: number | null; timeSec: string | null; memoryKb: number | null };
type Retained = { expiresAt: Date };

async function connect() {
  const db = await getDb();
  const members = db.collection<Member & Retained>("report_participants");
  const runs = db.collection<Run & Retained & { createdAt: Date }>("execution_logs");
  await Promise.all([
    members.createIndex({ roomId: 1, participantId: 1 }, { unique: true }),
    runs.createIndex({ roomId: 1 }),
    members.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
  ]);
  return { members, runs };
}

const pool = globalThis as typeof globalThis & { interviewMongo?: ReturnType<typeof connect> };

export function reportStore() {
  pool.interviewMongo ??= connect().catch(error => {
    delete pool.interviewMongo;
    throw error;
  });
  return pool.interviewMongo;
}

export async function storeParticipant(member: Member, availableUntil: number) {
  const store = await reportStore();
  const { roomId, participantId, name, role } = member;
  await store.members.updateOne({ roomId, participantId }, {
    $setOnInsert: { roomId, participantId, name, role, expiresAt: new Date(availableUntil) },
  }, { upsert: true });
  return true;
}

export async function storeExecution(run: Run, roomExpiry: number) {
  const store = await reportStore();
  await store.runs.insertOne({ ...run, createdAt: new Date(), expiresAt: new Date(roomExpiry + getReportRetentionMs()) });
  return true;
}
