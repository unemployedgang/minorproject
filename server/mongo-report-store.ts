import { MongoClient } from "mongodb";
import type { RoomTokenPayload } from "./auth";
import type { logExecution } from "./db";
import { getReportRetentionMs } from "./env";

type Member = Pick<RoomTokenPayload, "roomId" | "participantId" | "name" | "role">;
type Run = Parameters<typeof logExecution>[0];
type Retained = { expiresAt: Date };

async function connect(uri: string) {
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000, maxPoolSize: 8 });
  try {
    await client.connect();
    const db = client.db();
    const members = db.collection<Member & Retained>("report_participants");
    const runs = db.collection<Run & Retained & { createdAt: Date }>("execution_logs");
    await Promise.all([
      members.createIndex({ roomId: 1, participantId: 1 }, { unique: true }),
      runs.createIndex({ roomId: 1 }),
      members.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
      runs.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ]);
    return { members, runs };
  } catch (error) {
    await client.close();
    throw error;
  }
}

const pool = globalThis as typeof globalThis & { interviewMongo?: ReturnType<typeof connect> };

export function reportStore() {
  const uri = process.env.MONGODB_URI;
  if (!uri) return null;
  pool.interviewMongo ??= connect(uri).catch(error => {
    delete pool.interviewMongo;
    throw error;
  });
  return pool.interviewMongo;
}

export async function storeParticipant(member: Member, availableUntil: number) {
  const store = await reportStore();
  if (!store) return false;
  const { roomId, participantId, name, role } = member;
  await store.members.updateOne({ roomId, participantId }, {
    $setOnInsert: { roomId, participantId, name, role, expiresAt: new Date(availableUntil) },
  }, { upsert: true });
  return true;
}

export async function storeExecution(run: Run, roomExpiry: number) {
  const store = await reportStore();
  if (!store) return false;
  await store.runs.insertOne({ ...run, createdAt: new Date(), expiresAt: new Date(roomExpiry + getReportRetentionMs()) });
  return true;
}
