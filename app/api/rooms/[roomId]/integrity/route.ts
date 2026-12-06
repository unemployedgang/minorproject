import { authenticatedRoomToken } from "@/server/account-session";
import { NextResponse } from "next/server";
import {
  checkRateLimit,
  isAllowedOrigin,
} from "@/server/auth";
import {
  getIntegritySummary,
  getRoomById,
  logIntegrityEvent,
  VALID_INTEGRITY_EVENT_TYPES,
} from "@/server/db";
import type { IntegrityEventMetadata, IntegrityEventType } from "@/types/integrity";

const ROOM_ID_REGEX = /^[a-zA-Z0-9-]{8,64}$/;

export async function GET(
  request: Request,
  context: { params: Promise<{ roomId: string }> },
) {
  const { roomId } = await context.params;
  if (!ROOM_ID_REGEX.test(roomId)) {
    return NextResponse.json({ error: "Invalid room ID." }, { status: 400 });
  }

  const auth = await authenticatedRoomToken(request);
  if (!auth || auth.roomId !== roomId) {
    return NextResponse.json(
      { error: "Unauthorized room session." },
      { status: 401 },
    );
  }

  if (auth.role !== "interviewer") {
    return NextResponse.json(
      { error: "Only the room creator (interviewer) can view event logs." },
      { status: 403 },
    );
  }

  const room = await getRoomById(roomId);
  if (!room) {
    return NextResponse.json({ error: "Room not found." }, { status: 404 });
  }

  return NextResponse.json({
    ok: true,
    summary: await getIntegritySummary(roomId),
  });
}

export async function POST(
  request: Request,
  context: { params: Promise<{ roomId: string }> },
) {
  if (!isAllowedOrigin(request)) {
    return NextResponse.json({ error: "Origin not allowed." }, { status: 403 });
  }

  const { roomId } = await context.params;
  if (!ROOM_ID_REGEX.test(roomId)) {
    return NextResponse.json({ error: "Invalid room ID." }, { status: 400 });
  }

  const auth = await authenticatedRoomToken(request);
  if (!auth || auth.roomId !== roomId) {
    return NextResponse.json(
      { error: "Unauthorized room session." },
      { status: 401 },
    );
  }

  if (auth.role !== "interviewee") {
    return NextResponse.json(
      { error: "Integrity events are only logged for interviewees." },
      { status: 403 },
    );
  }

  const room = await getRoomById(roomId);
  if (!room) {
    return NextResponse.json({ error: "Room not found." }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  if (!body || typeof body !== "object") {
    return NextResponse.json(
      { error: "Request body must be an object." },
      { status: 400 },
    );
  }

  const { eventType, metadata, timestamp } = body as Record<string, unknown>;
  if (
    typeof eventType !== "string" ||
    !VALID_INTEGRITY_EVENT_TYPES.has(eventType)
  ) {
    return NextResponse.json(
      { error: "Unsupported integrity event type." },
      { status: 400 },
    );
  }

  if (
    room.status !== "active" &&
    eventType !== "fullscreen_exit_duration"
  ) {
    return NextResponse.json(
      { error: "This interview session is no longer active." },
      { status: 403 },
    );
  }

  const rateLimit = await checkRateLimit({
    key: `integrity:${roomId}:${auth.participantId}`,
    maxAttempts: 120,
    windowMs: 60 * 1000,
  });
  if (!rateLimit.allowed) {
    return NextResponse.json(
      { error: "Integrity event rate limit exceeded." },
      {
        status: 429,
        headers: { "Retry-After": String(rateLimit.retryAfterSeconds) },
      },
    );
  }

  const event = await logIntegrityEvent({
    roomId,
    participantId: auth.participantId,
    participantName: auth.name,
    eventType: eventType as IntegrityEventType,
    metadata:
      metadata && typeof metadata === "object"
        ? (metadata as IntegrityEventMetadata)
        : {},
    createdAt: typeof timestamp === "number" ? timestamp : undefined,
  });

  return NextResponse.json({
    ok: true,
    eventId: event.id,
  });
}
