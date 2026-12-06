import { currentAccount, authenticatedRoomToken } from "@/server/account-session";
import { getDb } from "@/server/db";
import { storeParticipant } from "@/server/mongo-report-store";
import { NextResponse } from "next/server";
import { extractBearerToken, isAllowedOrigin, verifyRoomToken } from "@/server/auth";
import {
  buildSessionReport,
  getReportRoom,
  signReportToken,
  verifyReportToken,
} from "@/server/session-report";

export const runtime = "nodejs";

type ReportContext = { params: Promise<{ roomId: string }> };
const ROOM_ID = /^[a-zA-Z0-9-]{8,64}$/;

function reportResponse(body: object, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request: Request, { params }: ReportContext) {
  const { roomId } = await params;
  if (!ROOM_ID.test(roomId)) return reportResponse({ error: "Invalid room ID." }, 400);

  const account = await currentAccount();
  if (!account) return reportResponse({ error: "Sign in to view this report." }, 401);
  const history = await (await getDb()).collection("rooms").findOne({ id: roomId, interviewer_id: { $type: "string" } }, { projection: { interviewer_id: 1 } });
  if (account.role !== "interviewer" || (history && history.interviewer_id !== account.id))
    return reportResponse({ error: "Only the interviewer can view this report." }, 403);

  // Anonymous rooms from before account registration use the original report credential.
  const token = extractBearerToken(request);
  const roomAuth = verifyRoomToken(token);
  const interviewer = history
    ? { roomId, participantId: account.id, name: account.name || account.email || "Interviewer" }
    : (roomAuth?.role === "interviewer" ? roomAuth : verifyReportToken(token));
  if (interviewer?.roomId !== roomId) return reportResponse({ error: "Interviewer authorization is required." }, 401);

  const now = Date.now();
  const room = await getReportRoom(roomId, now);
  if (!room || room.availableUntil <= now) return reportResponse({ error: "This report is no longer available." }, 404);
  if (room.status === "active" || room.endedAt === null) {
    return reportResponse({ error: "The report is available after the session ends." }, 409);
  }

  try {
    return reportResponse(await buildSessionReport({ ...room, status: room.status, endedAt: room.endedAt }, interviewer));
  } catch {
    return reportResponse({ error: "Report storage is unavailable. Please try again." }, 503);
  }
}

export async function POST(request: Request, { params }: ReportContext) {
  if (!isAllowedOrigin(request)) return reportResponse({ error: "Origin not allowed." }, 403);
  const { roomId } = await params;
  if (!ROOM_ID.test(roomId)) return reportResponse({ error: "Invalid room ID." }, 400);

  const auth = await authenticatedRoomToken(request);
  if (auth?.roomId !== roomId) return reportResponse({ error: "Unauthorized room session." }, 401);

  const now = Date.now();
  const room = await getReportRoom(roomId, now);
  if (!room || room.availableUntil <= now) return reportResponse({ error: "This report is no longer available." }, 404);
  if (room.status === "active") {
    try {
      await storeParticipant(auth, room.availableUntil);
    } catch {
      return reportResponse({ error: "Participant storage is unavailable. Please try again." }, 503);
    }
  }
  if (auth.role !== "interviewer") return reportResponse({ ok: true });

  const token = signReportToken(auth, room.availableUntil);
  return reportResponse({ ok: true, token });
}
