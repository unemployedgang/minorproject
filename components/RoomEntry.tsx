"use client";

import Brand from "./Brand";
import ThemeSwitch from "./ThemeSwitch";
import Link from "next/link";
import { FormEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { saveStoredRoomAuth } from "@/lib/room-auth-storage";
import { ArrowRight, Eye, EyeOff, KeyRound, Plus, LogIn } from "lucide-react";
function getRoomId(value: string) {
  const trimmed = value.trim();
  const match = trimmed.match(/\/room\/([^/?#]+)/);
  return match ? match[1] : trimmed;
}

interface RoomAuthResponse {
  ok?: boolean;
  roomId?: string;
  participantId?: string;
  name?: string;
  role?: "interviewer" | "interviewee";
  token?: string;
  expiresAt?: number;
  error?: string;
}

export default function RoomEntry({ mode }: { mode: "create" | "join" }) {
  const router = useRouter();
  const [name, setName] = useState("");
  const [createPassword, setCreatePassword] = useState("");
  const [roomCode, setRoomCode] = useState("");
  const [joinPassword, setJoinPassword] = useState("");
  const [showPasswords, setShowPasswords] = useState(false);
  const [busyAction, setBusyAction] = useState<"create" | "join" | null>(null);
  const [error, setError] = useState("");

  async function createRoom() {
    const participantName = name.trim();
    if (!participantName) {
      setError("Enter your name to continue.");
      return;
    }
    if (createPassword.length < 4) {
      setError("Enter a room password (at least 4 characters).");
      return;
    }
    if (!window.isSecureContext) {
      setError("Camera and microphone access requires HTTPS or localhost.");
      return;
    }

    setBusyAction("create");
    setError("");
    try {
      const response = await fetch("/api/rooms", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: participantName,
          password: createPassword,
        }),
      });
      const data = (await response.json()) as RoomAuthResponse;
      if (
        !response.ok ||
        !data.ok ||
        !data.roomId ||
        !data.token ||
        !data.participantId ||
        !data.expiresAt
      ) {
        setError(data.error || "Could not create room.");
        return;
      }

      saveStoredRoomAuth({
        roomId: data.roomId,
        token: data.token,
        participantId: data.participantId,
        name: data.name || participantName,
        role: data.role === "interviewer" ? "interviewer" : "interviewer",
        expiresAt: data.expiresAt,
      });
      router.push(`/room/${encodeURIComponent(data.roomId)}`);
    } catch {
      setError("Network error while creating the room.");
    } finally {
      setBusyAction(null);
    }
  }

  async function enterRoom(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const participantName = name.trim();
    const roomId = getRoomId(roomCode);

    if (!participantName) {
      setError("Enter your name to continue.");
      return;
    }
    if (!/^[a-zA-Z0-9-]{8,64}$/.test(roomId)) {
      setError("Enter a valid room code or room link.");
      return;
    }
    if (!joinPassword) {
      setError("Enter the room password.");
      return;
    }

    setBusyAction("join");
    setError("");
    try {
      const response = await fetch("/api/rooms/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomId,
          name: participantName,
          password: joinPassword,
        }),
      });
      const data = (await response.json()) as RoomAuthResponse;
      if (
        !response.ok ||
        !data.ok ||
        !data.token ||
        !data.participantId ||
        !data.expiresAt
      ) {
        setError(data.error || "Could not join room.");
        return;
      }

      saveStoredRoomAuth({
        roomId,
        token: data.token,
        participantId: data.participantId,
        name: data.name || participantName,
        role: data.role === "interviewer" ? "interviewer" : "interviewee",
        expiresAt: data.expiresAt,
      });
      router.push(`/room/${encodeURIComponent(roomId)}`);
    } catch {
      setError("Network error while joining the room.");
    } finally {
      setBusyAction(null);
    }
  }

  const inputClass =
    "w-full rounded-xl border border-edge bg-panel px-3.5 py-2.5 text-sm text-copy placeholder:text-secondary transition focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 focus:outline-none";
  const labelClass =
    "block text-xs font-semibold tracking-wide text-secondary uppercase";

  return (
    <main className="relative flex min-h-screen flex-col justify-between bg-canvas bg-[radial-gradient(var(--dot-color)_1px,transparent_1px)] [background-size:28px_28px] px-6 py-8 text-copy">
      <header className="mx-auto flex w-full max-w-4xl items-center justify-between rounded-full border border-edge/90 bg-panel/90 px-5 py-2.5 shadow-xs backdrop-blur-md">
        <Brand />
        <div className="flex items-center gap-3">
          <Link
            href="/"
            className="text-xs font-medium text-secondary transition hover:text-copy"
          >
            Home
          </Link>
          <ThemeSwitch />
        </div>
      </header>

      <div className="my-auto flex w-full justify-center py-10">
        <section className="w-full max-w-md rounded-2xl border border-edge bg-panel p-8 shadow-lg">
          <div className="inline-flex items-center gap-1.5 rounded-full border border-edge bg-tint px-3 py-1 font-mono text-[11px] font-semibold tracking-wider text-link uppercase">
            {mode === "create" ? (
              <>
                <Plus size={12} /> Host Session
              </>
            ) : (
              <>
                <LogIn size={12} /> Guest Access
              </>
            )}
          </div>

          <h1 className="mt-3 text-2xl font-bold tracking-tight text-copy">
            {mode === "create" ? "Create an interview" : "Join a room"}
          </h1>
          <p className="mt-1.5 text-sm leading-relaxed text-secondary">
            {mode === "create"
              ? "Choose a password to share with your guest."
              : "Use the link and password from your interviewer."}
          </p>

          <form
            onSubmit={(event) => {
              if (mode === "join") void enterRoom(event);
              else {
                event.preventDefault();
                void createRoom();
              }
            }}
            className="mt-6 space-y-4"
          >
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="name" className={labelClass}>
                  Your name
                </label>
                <button
                  type="button"
                  onClick={() => setShowPasswords((v) => !v)}
                  className="inline-flex items-center gap-1 font-mono text-[11px] font-medium text-secondary transition hover:text-copy"
                >
                  {showPasswords ? (
                    <>
                      <EyeOff size={12} /> Hide passwords
                    </>
                  ) : (
                    <>
                      <Eye size={12} /> Show passwords
                    </>
                  )}
                </button>
              </div>
              <input
                id="name"
                autoComplete="name"
                maxLength={60}
                placeholder="e.g. Alex"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setError("");
                }}
                className={inputClass}
              />
            </div>

            {mode === "create" ? (
              <>
                <div className="space-y-1.5">
                  <label htmlFor="create-password" className={labelClass}>
                    Set password for a new room
                  </label>
                  <div className="relative">
                    <input
                      id="create-password"
                      type={showPasswords ? "text" : "password"}
                      autoComplete="new-password"
                      maxLength={128}
                      placeholder="Minimum 4 characters"
                      value={createPassword}
                      onChange={(event) => {
                        setCreatePassword(event.target.value);
                        setError("");
                      }}
                      className={`${inputClass} pr-9`}
                    />
                    <KeyRound
                      size={14}
                      className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-secondary"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busyAction !== null}
                  className="mt-2 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-action px-6 text-sm font-medium text-on-action shadow-xs transition hover:bg-action-hover disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyAction === "create" ? (
                    "Creating room…"
                  ) : (
                    <>
                      Create interview <ArrowRight size={15} />
                    </>
                  )}
                </button>
              </>
            ) : (
              <>
                <div className="space-y-1.5">
                  <label htmlFor="room-code" className={labelClass}>
                    Room code or link
                  </label>
                  <input
                    id="room-code"
                    autoComplete="off"
                    placeholder="Paste a room code or link"
                    value={roomCode}
                    onChange={(event) => {
                      setRoomCode(event.target.value);
                      setError("");
                    }}
                    className={`${inputClass} font-mono`}
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="join-password" className={labelClass}>
                    Room password
                  </label>
                  <div className="relative">
                    <input
                      id="join-password"
                      type={showPasswords ? "text" : "password"}
                      autoComplete="current-password"
                      maxLength={128}
                      placeholder="Enter the shared room password"
                      value={joinPassword}
                      onChange={(event) => {
                        setJoinPassword(event.target.value);
                        setError("");
                      }}
                      className={`${inputClass} pr-9`}
                    />
                    <KeyRound
                      size={14}
                      className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-secondary"
                    />
                  </div>
                </div>

                <button
                  type="submit"
                  disabled={busyAction !== null}
                  className="mt-2 inline-flex h-11 w-full items-center justify-center gap-2 rounded-full bg-action px-6 text-sm font-medium text-on-action shadow-xs transition hover:bg-action-hover disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busyAction === "join" ? (
                    "Joining room…"
                  ) : (
                    <>
                      Join room <ArrowRight size={15} />
                    </>
                  )}
                </button>
              </>
            )}

            {error && (
              <p
                role="alert"
                className="rounded-xl border border-alert-edge bg-alert-surface px-3.5 py-2.5 text-xs font-medium text-alert"
              >
                {error}
              </p>
            )}
          </form>

          <div className="mt-6 border-t border-edge pt-5 text-center">
            <Link
              href={mode === "create" ? "/?action=join" : "/?action=create"}
              className="inline-flex items-center gap-1 text-xs font-semibold text-link transition hover:text-link hover:underline underline-offset-4"
            >
              {mode === "create"
                ? "Join an existing room"
                : "Create a new interview"}
              <ArrowRight size={13} />
            </Link>
          </div>
        </section>
      </div>

      <div className="h-4" aria-hidden="true" />
    </main>
  );
}