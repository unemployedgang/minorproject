import type { StoredRoomAuth } from "@/lib/room-auth-storage";

const STORAGE_PREFIX = "interview-room-report:";
const registrations = new Map<string, Promise<void>>();

export function getSessionReportToken(roomId: string): string | null {
  try {
    return sessionStorage.getItem(STORAGE_PREFIX + roomId);
  } catch {
    return null;
  }
}

export function prepareSessionReport(auth: StoredRoomAuth): Promise<void> {
  const key = auth.roomId + "/" + auth.participantId;
  const pending = registrations.get(key);
  if (pending) return pending;

  const registration = fetch("/api/rooms/" + encodeURIComponent(auth.roomId) + "/report", {
    method: "POST",
    headers: { Authorization: "Bearer " + auth.token },
    keepalive: true,
    signal: AbortSignal.timeout(4000),
  }).then(async (response) => {
    if (!response.ok) throw new Error("Report registration failed.");
    const body = (await response.json()) as { token?: unknown };
    if (auth.role === "interviewer" && typeof body.token === "string") {
      sessionStorage.setItem(STORAGE_PREFIX + auth.roomId, body.token);
    }
  }).catch(() => {
    registrations.delete(key);
  });
  registrations.set(key, registration);
  return registration;
}
