import { currentAccount } from "@/server/account-session";
import { NextResponse } from "next/server";
import {
  checkRateLimit,
  clearRateLimit,
  extractClientIp,
  isAllowedOrigin,
  signRoomToken,
  verifyPassword,
} from "@/server/auth";
import { getDb, getActiveParticipantCount, getRoomById } from "@/server/db";

const ROOM_ID_REGEX = /^[a-zA-Z0-9-]{8,64}$/;
const MAX_PARTICIPANTS = 2;

export async function POST(request: Request) {
  if (!isAllowedOrigin(request)) {
    return NextResponse.json({ error: "Origin not allowed." }, { status: 403 });
  }
  const account = await currentAccount();
  if (!account) return NextResponse.json({ error: "Sign in to continue." }, { status: 401 });

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid request body." }, { status: 400 });
  }

  const { roomId, password } = body as Record<string, unknown>;
  if (typeof roomId !== "string" || !ROOM_ID_REGEX.test(roomId)) {
    return NextResponse.json(
      { error: "Enter a valid room code or link." },
      { status: 400 },
    );
  }

  const participantName = (account.name || account.email || "Participant").slice(0, 60);

  if (typeof password !== "string" || !password) {
    return NextResponse.json(
      { error: "Enter the room password." },
      { status: 400 },
    );
  }

  const ip = extractClientIp(request);
  const lockKey = `join:${ip}:${roomId}`;
  const preCheck = await checkRateLimit({
    key: lockKey,
    maxAttempts: 5,
    windowMs: 10 * 60 * 1000,
    lockoutMs: 10 * 60 * 1000,
    increment: false,
  });

  if (!preCheck.allowed) {
    return NextResponse.json(
      {
        error: `Too many failed attempts. Locked out for ${preCheck.retryAfterSeconds}s.`,
      },
      {
        status: 429,
        headers: { "Retry-After": String(preCheck.retryAfterSeconds) },
      },
    );
  }

  const room = await getRoomById(roomId);
  if (!room) {
    await checkRateLimit({
      key: lockKey,
      maxAttempts: 5,
      windowMs: 10 * 60 * 1000,
      lockoutMs: 10 * 60 * 1000,
      increment: true,
    });
    return NextResponse.json(
      { error: "Invalid room code or password." },
      { status: 401 },
    );
  }

  if (room.status === "ended") {
    return NextResponse.json(
      { error: "This interview session has already ended." },
      { status: 410 },
    );
  }

  if (room.status === "expired" || room.expires_at <= Date.now()) {
    return NextResponse.json(
      { error: "This room has expired." },
      { status: 410 },
    );
  }

  const valid = await verifyPassword(password, room.password_hash);
  if (!valid) {
    const failResult = await checkRateLimit({
      key: lockKey,
      maxAttempts: 5,
      windowMs: 10 * 60 * 1000,
      lockoutMs: 10 * 60 * 1000,
      increment: true,
    });
    if (!failResult.allowed) {
      return NextResponse.json(
        {
          error: `Too many failed attempts. Locked out for ${failResult.retryAfterSeconds}s.`,
        },
        {
          status: 429,
          headers: { "Retry-After": String(failResult.retryAfterSeconds) },
        },
      );
    }
    return NextResponse.json(
      {
        error: `Invalid room code or password. ${failResult.remaining} attempt(s) remaining.`,
      },
      { status: 401 },
    );
  }

  await clearRateLimit(lockKey);

  const activeCount = await getActiveParticipantCount(roomId);
  const db = await getDb();
  if (activeCount >= MAX_PARTICIPANTS && !await db.collection("active_participants").findOne({ roomId, participantId: account.id })) {
    return NextResponse.json(
      { error: "This room already has 2 participants." },
      { status: 409 },
    );
  }

  const owner = room.interviewer_id === account.id;
  if ((account.role === "interviewer") !== owner)
    return NextResponse.json({ error: "Sign in with the appropriate role for this room." }, { status: 403 });
  if (room.interviewer_id && !owner) {
    const claim = await db.collection("rooms").updateOne({
      id: roomId, status: "active", expires_at: { $gt: Date.now() },
      $or: [{ interviewee_id: null }, { interviewee_id: account.id }],
    }, { $set: { interviewee_id: account.id } });
    if (!claim.matchedCount) return NextResponse.json({ error: "This interview is unavailable for this account." }, { status: 409 });
  }
  const participantId = account.id;
  const token = signRoomToken({
    roomId,
    participantId,
    name: participantName,
    role: account.role,
    expiresAt: room.expires_at,
  });

  return NextResponse.json({
    ok: true,
    roomId,
    participantId,
    name: participantName,
    role: account.role,
    token,
    expiresAt: room.expires_at,
  });
}
