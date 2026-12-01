"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { io, Socket } from "socket.io-client";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import ExecutionPanel from "@/components/ExecutionPanel";
import InterviewRecordingControls from "@/components/InterviewRecordingControls";
import {
  DEFAULT_LANGUAGE_ID,
  getLanguageConfig,
  isStarterTemplate,
} from "@/lib/languages";
import {
  clearStoredRoomAuth,
  getStoredRoomAuth,
  saveStoredRoomAuth,
  type StoredRoomAuth,
} from "@/lib/room-auth-storage";
import {
  acquireSystemKeyboardLock,
  releaseSystemKeyboardLock,
  type KeyboardLockState,
} from "@/lib/keyboard-lock";
import { useEventLogger, type RoomClipboardTarget } from "@/lib/event-logger";
import { getSessionReportToken, prepareSessionReport } from "@/lib/session-report";
import { useInterviewRecording } from "@/lib/use-interview-recording";
import { YjsSocketProvider } from "@/lib/yjs-socket-provider";
import type { ExecutionResult } from "@/types/execution";
import type {
  IntegrityEventRecord,
  ParticipantRole,
  RoomIntegritySummary,
} from "@/types/integrity";
import type {
  ClientToServerEvents,
  JoinResponse,
  Participant,
  ServerToClientEvents,
  Signal,
} from "@/types/signaling";

const CollaborativeEditor = dynamic(
  () => import("@/components/CollaborativeEditor"),
  {
    ssr: false,
    loading: () => (
      <div className="editor-loading">Loading collaborative editor…</div>
    ),
  },
);

type PeerConnection = RTCPeerConnection;
type RoomSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type AuthPhase = "checking" | "password_prompt" | "authorized" | "ended" | "unavailable";

const MIC_VOLUME_THRESHOLD = 40;

const ICE_SERVERS: RTCIceServer[] = [
  { urls: "stun:stun.l.google.com:19302" },
  ...(process.env.NEXT_PUBLIC_TURN_URL
    ? [
        {
          urls: process.env.NEXT_PUBLIC_TURN_URL,
          username: process.env.NEXT_PUBLIC_TURN_USERNAME,
          credential: process.env.NEXT_PUBLIC_TURN_CREDENTIAL,
        },
      ]
    : []),
];

function applyTextDiff(ytext: Y.Text, nextValue: string) {
  const prevValue = ytext.toString();
  if (prevValue === nextValue) return;

  let start = 0;
  while (
    start < prevValue.length &&
    start < nextValue.length &&
    prevValue[start] === nextValue[start]
  ) {
    start++;
  }

  let prevEnd = prevValue.length;
  let nextEnd = nextValue.length;
  while (
    prevEnd > start &&
    nextEnd > start &&
    prevValue[prevEnd - 1] === nextValue[nextEnd - 1]
  ) {
    prevEnd--;
    nextEnd--;
  }

  const deleteCount = prevEnd - start;
  const insertText = nextValue.slice(start, nextEnd);
  if (deleteCount > 0) ytext.delete(start, deleteCount);
  if (insertText.length > 0) ytext.insert(start, insertText);
}

function formatEventLabel(event: IntegrityEventRecord): string {
  switch (event.eventType) {
    case "alt_tab": {
      const reason = event.metadata?.reason;
      return reason ? `Alt+Tab / Focus loss (${reason})` : "Alt+Tab / Focus loss";
    }
    case "focus_state":
      if (event.metadata.state === "away") return "Room lost focus";
      if (event.metadata.state === "stopped") return "Focus tracking stopped";
      return "Room in focus";
    case "fullscreen_exit":
      return "Exited fullscreen";
    case "fullscreen_enter":
      return "Entered fullscreen";
    case "fullscreen_exit_duration": {
      const ms = typeof event.metadata?.durationMs === "number" ? event.metadata.durationMs : 0;
      const secs = Math.max(0, Math.round(ms / 1000));
      return `Time outside fullscreen (+${secs}s)`;
    }
    case "copy_paste": {
      const action = event.metadata?.action || "clipboard";
      const source = event.metadata?.source;
      const len =
        typeof event.metadata?.textLength === "number"
          ? event.metadata.textLength
          : typeof event.metadata?.text === "string"
            ? event.metadata.text.length
            : null;
      const lenSuffix = len !== null ? ` · ${len} chars` : "";
      return source
        ? `${String(action).toUpperCase()} (${source}${lenSuffix})`
        : `${String(action).toUpperCase()} event${lenSuffix}`;
    }
    default:
      return event.eventType;
  }
}

function formatRemainingTime(expiresAt: number | null): string | null {
  if (!expiresAt) return null;
  const diffMs = Math.max(0, expiresAt - Date.now());
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins >= 60) {
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return `${hrs}h ${mins}m left`;
  }
  return `${totalMins}m left`;
}

export default function RoomPage() {
  const params = useParams<{ roomId: string }>();
  const router = useRouter();
  const roomId = useMemo(() => decodeURIComponent(params.roomId), [params.roomId]);

  const [authPhase, setAuthPhase] = useState<AuthPhase>("checking");
  const [roomAuth, setRoomAuth] = useState<StoredRoomAuth | null>(null);
  const [gateName, setGateName] = useState("");
  const [gatePassword, setGatePassword] = useState("");
  const [gateError, setGateError] = useState("");
  const [gateSubmitting, setGateSubmitting] = useState(false);
  const [endedMessage, setEndedMessage] = useState("");

  const [participants, setParticipants] = useState<Participant[]>([]);
  const [myId, setMyId] = useState("");
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream>>({});
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [status, setStatus] = useState("Connecting…");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [remainingLabel, setRemainingLabel] = useState<string | null>(null);
  const [endingSession, setEndingSession] = useState(false);
  const [isFullscreenActive, setIsFullscreenActive] = useState(false);
  const [showFullscreenOverlay, setShowFullscreenOverlay] = useState(false);
  const [showFocusLossOverlay, setShowFocusLossOverlay] = useState(false);
  const [keyboardLockState, setKeyboardLockState] =
    useState<KeyboardLockState>("inactive");
  const [enablingMedia, setEnablingMedia] = useState(false);
  const [currentVolume, setCurrentVolume] = useState(0);
  const [peakVolume, setPeakVolume] = useState(0);
  const [micCheckPassed, setMicCheckPassed] = useState(false);
  const [sessionIdCopied, setSessionIdCopied] = useState(false);
  const [finalSummary, setFinalSummary] = useState<RoomIntegritySummary | null>(null);
  const [showEventTimeline, setShowEventTimeline] = useState(false);
  const isRequestingKeyboardLockRef = useRef(false);
  const isLoggerSuspendedRef = useRef(false);

  const [yjsSession, setYjsSession] = useState<{
    doc: Y.Doc;
    awareness: Awareness;
  } | null>(null);
  const [language, setLanguage] = useState(DEFAULT_LANGUAGE_ID);
  const [stdin, setStdin] = useState("");
  const [executionResult, setExecutionResult] = useState<ExecutionResult | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [runningBy, setRunningBy] = useState<string | null>(null);

  const socketRef = useRef<RoomSocket | null>(null);
  const localStreamRef = useRef<MediaStream | null>(null);
  const yjsProviderRef = useRef<YjsSocketProvider | null>(null);
  const yjsDocRef = useRef<Y.Doc | null>(null);
  const yjsAwarenessRef = useRef<Awareness | null>(null);
  const peerConnections = useRef(new Map<string, PeerConnection>());
  const peerStreams = useRef(new Map<string, MediaStream>());
  const pendingCandidates = useRef(new Map<string, RTCIceCandidateInit[]>());
  const hasTerminatedRef = useRef(false);
  isLoggerSuspendedRef.current =
    hasTerminatedRef.current || isRequestingKeyboardLockRef.current;

  const name = roomAuth?.name || "Guest";
  const role: ParticipantRole = roomAuth?.role ?? "interviewee";
  const isInterviewer = role === "interviewer";
  const isInterviewerRef = useRef(isInterviewer);
  isInterviewerRef.current = isInterviewer;
  const recording = useInterviewRecording(roomId, isInterviewer, socketRef);
  const { onMessage: onRecordingMessage, stop: stopRecording } = recording;
  const recordingPeer = participants.find((participant) => participant.id !== myId);
  const editorClipboardTargetRef = useRef<(() => RoomClipboardTarget | null) | null>(null);

  const {
    observedTotals,
    roomSummary,
    recentEvents,
    isIntervieweeOutsideFullscreen,
    flushPendingDuration,
    refreshSummary,
    applyServerUpdate,
    copyRoomText,
  } = useEventLogger({
    enabled: authPhase === "authorized" && isFullscreenActive,
    role,
    roomId,
    token: roomAuth?.token ?? null,
    socketRef,
    isSuspendedRef: isLoggerSuspendedRef,
    getEditorClipboardTarget: () => editorClipboardTargetRef.current?.() ?? null,
    onAltTab: () => {
      setShowFocusLossOverlay(true);
      setNotice("Alt+Tab and switching windows/tabs are disabled.");
    },
    onFullscreenExit: () => {
      releaseSystemKeyboardLock();
      setKeyboardLockState("inactive");
      setShowFullscreenOverlay(true);
      setNotice("Fullscreen exited. Re-enter fullscreen to continue.");
    },
    onFullscreenEnter: () => {
      setShowFullscreenOverlay(false);
    },
    onCopyPasteAttempt: () => {
      setNotice("You can paste text copied within this room.");
    },
  });

  const applyServerUpdateRef = useRef(applyServerUpdate);
  applyServerUpdateRef.current = applyServerUpdate;
  const refreshSummaryRef = useRef(refreshSummary);
  refreshSummaryRef.current = refreshSummary;
  const flushPendingDurationRef = useRef(flushPendingDuration);
  flushPendingDurationRef.current = flushPendingDuration;
  const roomSummaryRef = useRef(roomSummary);
  roomSummaryRef.current = roomSummary;

  const teardownYjs = useCallback(() => {
    yjsProviderRef.current?.destroy();
    yjsProviderRef.current = null;
    yjsAwarenessRef.current?.destroy();
    yjsAwarenessRef.current = null;
    yjsDocRef.current?.destroy();
    yjsDocRef.current = null;
    setYjsSession(null);
  }, []);

  const closePeers = useCallback(() => {
    for (const connection of peerConnections.current.values()) connection.close();
    peerConnections.current.clear();
    peerStreams.current.clear();
    pendingCandidates.current.clear();
    setRemoteStreams({});
  }, []);

  const stopMedia = useCallback(() => {
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    setLocalStream(null);
  }, []);

  // Step 1: Check stored room JWT or probe room status for inline password gate
  useEffect(() => {
    let cancelled = false;
    const savedName = sessionStorage.getItem("interview-room-name")?.trim() || "";
    if (savedName) setGateName(savedName);

    async function checkAccess() {
      if (!/^[a-zA-Z0-9-]{8,64}$/.test(roomId)) {
        setEndedMessage("That room link is invalid.");
        setAuthPhase("unavailable");
        return;
      }

      const existing = getStoredRoomAuth(roomId);
      try {
        const res = await fetch(`/api/rooms/${encodeURIComponent(roomId)}`);
        if (cancelled) return;
        const info = (await res.json()) as {
          exists: boolean;
          status: string;
          expiresAt?: number;
        };

        if (!res.ok || !info.exists) {
          clearStoredRoomAuth(roomId);
          setEndedMessage("This interview room does not exist or has been purged.");
          setAuthPhase("unavailable");
          return;
        }
        if (info.status === "ended" || info.status === "expired") {
          if (existing?.role === "interviewer") await prepareSessionReport(existing);
          if (cancelled) return;
          clearStoredRoomAuth(roomId);
          setEndedMessage(
            info.status === "expired"
              ? "This room has expired."
              : "This interview session has ended.",
          );
          setAuthPhase("ended");
          return;
        }

        if (existing) {
          setRoomAuth(existing);
          setAuthPhase("authorized");
        } else {
          setAuthPhase("password_prompt");
        }
      } catch {
        if (cancelled) return;
        if (existing) {
          setRoomAuth(existing);
          setAuthPhase("authorized");
        } else {
          setGateError("Could not verify room status. Please try again.");
          setAuthPhase("password_prompt");
        }
      }
    }

    void checkAccess();
    return () => {
      cancelled = true;
    };
  }, [roomId]);

  useEffect(() => {
    if (authPhase === "authorized" && roomAuth) void prepareSessionReport(roomAuth);
  }, [authPhase, roomAuth]);

  // Countdown badge for room TTL
  useEffect(() => {
    if (!roomAuth?.expiresAt) {
      setRemainingLabel(null);
      return;
    }
    const update = () => setRemainingLabel(formatRemainingTime(roomAuth.expiresAt));
    update();
    const timer = setInterval(update, 30_000);
    return () => clearInterval(timer);
  }, [roomAuth?.expiresAt]);

  const sendSignal = useCallback((targetId: string, signal: Signal) => {
    socketRef.current?.emit("room:signal", { targetId, signal });
  }, []);

  const makePeerConnection = useCallback(
    (peer: Participant) => {
      const existing = peerConnections.current.get(peer.id);
      if (existing) return existing;

      const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      peerConnections.current.set(peer.id, connection);

      const currentLocalStream = localStreamRef.current;
      for (const track of currentLocalStream?.getTracks() ?? []) {
        if (currentLocalStream) connection.addTrack(track, currentLocalStream);
      }

      connection.onicecandidate = (event) => {
        if (event.candidate) {
          sendSignal(peer.id, {
            type: "candidate",
            candidate: event.candidate.toJSON(),
          });
        }
      };
      connection.ontrack = (event) => {
        const stream =
          peerStreams.current.get(peer.id) ?? event.streams[0] ?? new MediaStream();
        if (!stream.getTracks().some((track) => track.id === event.track.id)) {
          stream.addTrack(event.track);
        }
        peerStreams.current.set(peer.id, stream);
        setRemoteStreams((current) => ({ ...current, [peer.id]: stream }));
      };
      connection.onconnectionstatechange = () => {
        if (connection.connectionState === "failed") {
          setError(
            `Video connection to ${peer.name} failed. Check your network and try rejoining.`,
          );
        }
      };

      return connection;
    },
    [sendSignal],
  );

  const handleSignal = useCallback(
    async (message: { fromId: string; fromName: string; signal: Signal }) => {
      const peer = { id: message.fromId, name: message.fromName };
      const connection = makePeerConnection(peer);

      if (message.signal.type === "candidate") {
        if (connection.remoteDescription) {
          await connection.addIceCandidate(message.signal.candidate);
        } else {
          const queued = pendingCandidates.current.get(peer.id) ?? [];
          queued.push(message.signal.candidate);
          pendingCandidates.current.set(peer.id, queued);
        }
        return;
      }

      await connection.setRemoteDescription(message.signal.description);
      const queued = pendingCandidates.current.get(peer.id) ?? [];
      pendingCandidates.current.delete(peer.id);
      for (const candidate of queued) await connection.addIceCandidate(candidate);

      if (message.signal.description.type === "offer") {
        const answer = await connection.createAnswer();
        await connection.setLocalDescription(answer);
        if (connection.localDescription) {
          sendSignal(peer.id, {
            type: "description",
            description: connection.localDescription.toJSON(),
          });
        }
      }
    },
    [makePeerConnection, sendSignal],
  );

  // Step 2: Connect WebRTC + Socket.IO + Yjs once authorized and in strict fullscreen
  useEffect(() => {
    if (authPhase !== "authorized" || !roomAuth || !isFullscreenActive) return;

    let disposed = false;
    const activeToken = roomAuth.token;
    const participantName = roomAuth.name;

    async function join() {
      let stream = localStreamRef.current;
      if (!stream || stream.getTracks().length === 0 || !stream.active) {
        if (navigator.mediaDevices?.getUserMedia) {
          try {
            setStatus("Connecting camera and microphone…");
            stream = await navigator.mediaDevices.getUserMedia({
              audio: true,
              video: true,
            });
            if (disposed) {
              stream.getTracks().forEach((track) => track.stop());
              return;
            }
            localStreamRef.current = stream;
            setLocalStream(stream);
          } catch (mediaError) {
            if (disposed) return;
            setNotice(
              mediaError instanceof Error
                ? `Camera/mic unavailable (${mediaError.message}). Joined in editor-only mode.`
                : "Camera/mic unavailable. Joined in editor-only mode.",
            );
          }
        } else {
          setNotice(
            "Camera and microphone require HTTPS or localhost. Joined in editor-only mode.",
          );
        }
      }

      if (stream) {
        // Enforce that camera and mic tracks remain on continuously
        stream.getTracks().forEach((track) => {
          track.enabled = true;
          track.onended = () => {
            setNotice(`Warning: ${track.kind} hardware was disconnected.`);
          };
        });
      }

      if (disposed) return;

      const signalingUrl =
        process.env.NEXT_PUBLIC_SIGNALING_URL ||
        window.location.origin.replace(/:\d+$/, ":3001");
      const socket: RoomSocket = io(signalingUrl, {
        auth: { token: activeToken },
      });
      socketRef.current = socket;
      socket.on("room:recording", onRecordingMessage);

      socket.on("connect", () => {
        setStatus("Joining room…");
        socket.emit(
          "room:join",
          { roomId, name: participantName },
          async (response: JoinResponse) => {
            if (disposed) return;
            if (!response.ok) {
              setStatus("Unable to join");
              setError(response.error);
              return;
            }

            setMyId(response.participantId);
            setParticipants([
              ...response.participants,
              { id: response.participantId, name: participantName },
            ]);
            if (response.lastExecution) {
              setExecutionResult(response.lastExecution);
            }
            setStatus("Connected");
            setError("");
            void refreshSummaryRef.current();

            teardownYjs();
            const doc = new Y.Doc();
            const awareness = new Awareness(doc);
            const roomState = doc.getMap<string | boolean>("roomState");
            const codeText = doc.getText("code");
            const stdinText = doc.getText("stdin");

            const syncLanguageFromDoc = () => {
              const lang = roomState.get("language");
              if (typeof lang === "string") {
                setLanguage(lang);
              }
            };
            const syncStdinFromDoc = () => {
              setStdin(stdinText.toString());
            };

            roomState.observe(syncLanguageFromDoc);
            stdinText.observe(syncStdinFromDoc);

            const provider = new YjsSocketProvider(socket, doc, awareness);
            yjsDocRef.current = doc;
            yjsAwarenessRef.current = awareness;
            yjsProviderRef.current = provider;
            setYjsSession({ doc, awareness });

            provider.onSynced(() => {
              if (disposed) return;
              if (!roomState.get("initialized") && codeText.length === 0) {
                doc.transact(() => {
                  if (!roomState.get("initialized") && codeText.length === 0) {
                    roomState.set("initialized", true);
                    roomState.set("language", DEFAULT_LANGUAGE_ID);
                    codeText.insert(
                      0,
                      getLanguageConfig(DEFAULT_LANGUAGE_ID).starterCode,
                    );
                  }
                });
              }
              syncLanguageFromDoc();
              syncStdinFromDoc();
            });

            try {
              for (const peer of response.participants) {
                const connection = makePeerConnection(peer);
                const offer = await connection.createOffer();
                await connection.setLocalDescription(offer);
                if (connection.localDescription) {
                  sendSignal(peer.id, {
                    type: "description",
                    description: connection.localDescription.toJSON(),
                  });
                }
              }
            } catch (joinError) {
              setError(
                joinError instanceof Error
                  ? joinError.message
                  : "Could not start the video connection.",
              );
            }
          },
        );
      });

      socket.on("room:peer-joined", (peer) => {
        setParticipants((current) =>
          current.some((participant) => participant.id === peer.id)
            ? current
            : [...current, peer],
        );
      });

      socket.on("room:peer-left", ({ id }) => {
        stopRecording(false, id);
        peerConnections.current.get(id)?.close();
        peerConnections.current.delete(id);
        peerStreams.current.delete(id);
        pendingCandidates.current.delete(id);
        setRemoteStreams((current) => {
          const next = { ...current };
          delete next[id];
          return next;
        });
        setParticipants((current) =>
          current.filter((participant) => participant.id !== id),
        );
      });

      socket.on("room:ended", async ({ reason, byName }) => {
        if (disposed) return;
        stopRecording(false);
        await flushPendingDurationRef.current(true);
        if (roomAuth?.role === "interviewer") await prepareSessionReport(roomAuth);
        if (isInterviewerRef.current) {
          const latestSummary = (await refreshSummaryRef.current()) ?? roomSummaryRef.current;
          if (latestSummary) setFinalSummary(latestSummary);
        }
        releaseSystemKeyboardLock();
        setKeyboardLockState("inactive");
        clearStoredRoomAuth(roomId);
        teardownYjs();
        closePeers();
        stopMedia();
        socket.disconnect();
        setEndedMessage(
          reason === "expired"
            ? "This room has expired."
            : byName
              ? `Session ended by ${byName}.`
              : "This interview session has ended.",
        );
        setAuthPhase("ended");
      });

      socket.on("room:signal", (message) => {
        void handleSignal(message).catch((signalError: unknown) => {
          setError(
            signalError instanceof Error
              ? signalError.message
              : "A video connection error occurred.",
          );
        });
      });

      socket.on("code:running", ({ byName }) => {
        setIsRunning(true);
        setRunningBy(byName);
      });

      socket.on("code:result", (result) => {
        setIsRunning(false);
        setRunningBy(null);
        setExecutionResult(result);
      });

      socket.on("integrity:update", ({ summary }) => {
        applyServerUpdateRef.current(summary);
      });

      socket.on("connect_error", (connErr) => {
        const msg = connErr?.message || "";
        if (msg.toLowerCase().includes("unauthorized")) {
          clearStoredRoomAuth(roomId);
          setGateError("Your session expired. Re-enter the room password.");
          setAuthPhase("password_prompt");
          return;
        }
        if (msg.toLowerCase().includes("ended") || msg.toLowerCase().includes("expired")) {
          clearStoredRoomAuth(roomId);
          setEndedMessage(msg);
          setAuthPhase("ended");
          return;
        }
        setStatus("Connection error");
        setError(
          "Could not reach the signaling server. Make sure the app server is running.",
        );
      });

      socket.on("disconnect", () => {
        if (!disposed) {
          stopRecording(false);
          closePeers();
          teardownYjs();
          setParticipants([]);
          setMyId("");
          setStatus("Reconnecting…");
        }
      });
    }

    void join();

    return () => {
      disposed = true;
      stopRecording(false);
      teardownYjs();
      socketRef.current?.disconnect();
      socketRef.current = null;
      closePeers();
      stopMedia();
    };
  }, [
    authPhase,
    roomAuth,
    isFullscreenActive,
    closePeers,
    handleSignal,
    makePeerConnection,
    onRecordingMessage,
    roomId,
    sendSignal,
    stopMedia,
    stopRecording,
    teardownYjs,
  ]);

  // Continuous lock: ensure camera and mic tracks are strictly enabled
  useEffect(() => {
    if (!localStream) return;
    const interval = setInterval(() => {
      localStream.getTracks().forEach((track) => {
        if (!track.enabled) track.enabled = true;
      });
    }, 1000);
    return () => clearInterval(interval);
  }, [localStream]);

  const enterFullscreenAndLockKeyboard = useCallback(async () => {
    const docEl = document.documentElement as HTMLElement & {
      webkitRequestFullscreen?: () => Promise<void>;
    };
    const alreadyFullscreen = Boolean(
      document.fullscreenElement ||
        (document as unknown as { webkitFullscreenElement?: Element })
          .webkitFullscreenElement,
    );

    if (!alreadyFullscreen) {
      if (docEl.requestFullscreen) {
        await docEl.requestFullscreen();
      } else if (docEl.webkitRequestFullscreen) {
        await docEl.webkitRequestFullscreen();
      }
    }

    isRequestingKeyboardLockRef.current = true;
    try {
      const lockState = await acquireSystemKeyboardLock();
      setKeyboardLockState(lockState);
      if (lockState === "denied") {
        setNotice(
          "Keyboard lock permission was declined. Allow keyboard lock for OS-level Alt+Tab blocking; window-switch detection remains active.",
        );
      } else if (lockState === "unsupported") {
        setNotice(
          "This browser does not support the Keyboard Lock API (use Chrome or Edge to intercept OS-level Alt+Tab). Window-switch detection is active.",
        );
      }
      return lockState;
    } finally {
      setTimeout(() => {
        isRequestingKeyboardLockRef.current = false;
      }, 150);
    }
  }, []);

  // Handler to close session automatically when exiting fullscreen
  const terminateSessionDueToFullscreenExit = useCallback(async () => {
    if (hasTerminatedRef.current) return;
    hasTerminatedRef.current = true;

    await flushPendingDurationRef.current(true);
    if (isInterviewerRef.current) {
      const latestSummary = (await refreshSummaryRef.current()) ?? roomSummaryRef.current;
      if (latestSummary) setFinalSummary(latestSummary);
    }

    const codeSnapshot = yjsDocRef.current?.getText("code").toString() ?? "";
    const activeLanguage =
      (yjsDocRef.current?.getMap<string | boolean>("roomState").get("language") as string) ||
      language;

    try {
      if (roomAuth?.token) {
        await fetch(`/api/rooms/${encodeURIComponent(roomId)}/end`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${roomAuth.token}`,
          },
          body: JSON.stringify({ codeSnapshot, language: activeLanguage }),
        });
      }
    } catch {
      // Ignore network errors on emergency exit
    }

    releaseSystemKeyboardLock();
    setKeyboardLockState("inactive");
    socketRef.current?.emit("room:end");
    clearStoredRoomAuth(roomId);
    teardownYjs();
    closePeers();
    stopMedia();
    socketRef.current?.disconnect();

    setIsFullscreenActive(false);
    setEndedMessage(
      "Session automatically closed: You exited fullscreen mode. Strict fullscreen is required throughout the interview.",
    );
    setAuthPhase("ended");
  }, [closePeers, language, roomId, roomAuth, stopMedia, teardownYjs]);

  async function reenterFullscreen() {
    try {
      window.focus();
      await enterFullscreenAndLockKeyboard();
      setShowFullscreenOverlay(false);
      setShowFocusLossOverlay(false);
      setError("");
    } catch (err) {
      console.warn("Fullscreen re-entry failed:", err);
      setError("Could not re-enter fullscreen. Click the button again to continue.");
    }
  }

  // Microphone volume threshold check for pre-session verification
  useEffect(() => {
    if (authPhase !== "authorized" || isFullscreenActive || !localStream) {
      return;
    }

    const audioTracks = localStream.getAudioTracks();
    if (audioTracks.length === 0) return;

    const AudioContextClass =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioContextClass) return;

    let audioContext: AudioContext;
    try {
      audioContext = new AudioContextClass();
      if (audioContext.state === "suspended") {
        void audioContext.resume();
      }
    } catch {
      return;
    }

    const source = audioContext.createMediaStreamSource(localStream);
    const analyser = audioContext.createAnalyser();
    analyser.fftSize = 256;
    analyser.smoothingTimeConstant = 0.2;
    source.connect(analyser);

    const dataArray = new Uint8Array(analyser.frequencyBinCount);
    let animationFrameId: number;
    let localPeak = 0;
    let lastUiUpdate = 0;
    let lastDisplayedVol = -1;

    const checkVolume = () => {
      analyser.getByteTimeDomainData(dataArray);
      let maxDev = 0;
      for (let i = 0; i < dataArray.length; i++) {
        const dev = Math.abs(dataArray[i] - 128);
        if (dev > maxDev) maxDev = dev;
      }

      // Convert max deviation (0-128) to 0-100% volume
      const vol = Math.min(100, Math.round((maxDev / 128) * 160));

      const now = performance.now();
      if (vol !== lastDisplayedVol && now - lastUiUpdate >= 65) {
        lastDisplayedVol = vol;
        lastUiUpdate = now;
        setCurrentVolume(vol);
      }

      if (vol > localPeak) {
        localPeak = vol;
        setPeakVolume(localPeak);
      }

      if (vol > MIC_VOLUME_THRESHOLD || localPeak > MIC_VOLUME_THRESHOLD) {
        setMicCheckPassed(true);
      }

      animationFrameId = requestAnimationFrame(checkVolume);
    };

    animationFrameId = requestAnimationFrame(checkVolume);

    return () => {
      cancelAnimationFrame(animationFrameId);
      try {
        audioContext.close();
      } catch {}
    };
  }, [authPhase, isFullscreenActive, localStream]);

  async function startSessionWithMediaAndFullscreen() {
    if (enablingMedia) return;
    setEnablingMedia(true);
    setGateError("");

    let stream = localStreamRef.current;
    if (!stream || stream.getTracks().length === 0 || !stream.active) {
      if (!navigator.mediaDevices?.getUserMedia) {
        setGateError("Your browser does not support camera and microphone access.");
        setEnablingMedia(false);
        return;
      }

      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: true,
          video: true,
        });
        stream.getTracks().forEach((track) => {
          track.enabled = true;
          track.onended = () => {
            setNotice(`Warning: ${track.kind} hardware was disconnected.`);
          };
        });
        localStreamRef.current = stream;
        setLocalStream(stream);
        setEnablingMedia(false);
        // After enabling devices, allow user to test mic above 40% volume
        return;
      } catch (mediaErr) {
        setEnablingMedia(false);
        const isDenied =
          mediaErr instanceof Error &&
          (mediaErr.name === "NotAllowedError" || mediaErr.name === "PermissionDeniedError");
        setGateError(
          isDenied
            ? "Camera and microphone permissions were denied. You must grant camera and mic permissions in your browser before entering the session."
            : mediaErr instanceof Error
            ? `Camera/mic error: ${mediaErr.message}`
            : "Camera and microphone access is required to proceed.",
        );
        return;
      }
    }

    // Require mic volume verification (> 40% volume)
    if (!micCheckPassed) {
      setGateError(
        `Microphone check required: Speak into your microphone so volume goes above ${MIC_VOLUME_THRESHOLD}% to unlock the session.`,
      );
      setEnablingMedia(false);
      return;
    }

    // For interviewer: enter the room directly without forcing fullscreen/keyboard lock.
    // For interviewee: enforce strict fullscreen & system keyboard lock.
    if (isInterviewer) {
      hasTerminatedRef.current = false;
      setShowFocusLossOverlay(false);
      setIsFullscreenActive(true);
      setEnablingMedia(false);
      return;
    }

    // Now that camera and mic are permitted and voice check passed, enter fullscreen & lock system keys
    try {
      await enterFullscreenAndLockKeyboard();
      hasTerminatedRef.current = false;
      setShowFocusLossOverlay(false);
      setIsFullscreenActive(true);
    } catch {
      releaseSystemKeyboardLock();
      setKeyboardLockState("inactive");
      setGateError(
        "Fullscreen access was blocked or denied. Strict fullscreen mode is mandatory to enter the interview.",
      );
    } finally {
      setEnablingMedia(false);
    }
  }

  async function handleGateSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedName = gateName.trim();
    if (!trimmedName) {
      setGateError("Enter your name to join.");
      return;
    }
    if (!gatePassword) {
      setGateError("Enter the room password.");
      return;
    }

    setGateSubmitting(true);
    setGateError("");
    try {
      const response = await fetch("/api/rooms/join", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roomId,
          name: trimmedName,
          password: gatePassword,
        }),
      });
      const data = (await response.json()) as {
        ok?: boolean;
        token?: string;
        participantId?: string;
        name?: string;
        role?: ParticipantRole;
        expiresAt?: number;
        error?: string;
      };

      if (!response.ok || !data.ok || !data.token || !data.participantId || !data.expiresAt) {
        setGateError(data.error || "Could not join room.");
        return;
      }

      const authPayload: StoredRoomAuth = {
        roomId,
        token: data.token,
        participantId: data.participantId,
        name: data.name || trimmedName,
        role: data.role === "interviewer" ? "interviewer" : "interviewee",
        expiresAt: data.expiresAt,
      };
      saveStoredRoomAuth(authPayload);
      setRoomAuth(authPayload);
      setAuthPhase("authorized");
    } catch {
      setGateError("Network error while verifying room password.");
    } finally {
      setGateSubmitting(false);
    }
  }

  const handleLanguageChange = useCallback((nextLanguageId: string) => {
    const doc = yjsDocRef.current;
    if (!doc) return;

    const roomState = doc.getMap<string | boolean>("roomState");
    const codeText = doc.getText("code");

    doc.transact(() => {
      roomState.set("language", nextLanguageId);
      if (isStarterTemplate(codeText.toString())) {
        codeText.delete(0, codeText.length);
        codeText.insert(0, getLanguageConfig(nextLanguageId).starterCode);
      }
    });
  }, []);

  const handleStdinChange = useCallback((nextValue: string) => {
    const doc = yjsDocRef.current;
    setStdin(nextValue);
    if (!doc) return;
    const stdinText = doc.getText("stdin");
    doc.transact(() => {
      applyTextDiff(stdinText, nextValue);
    });
  }, []);

  const handleRunCode = useCallback(async () => {
    const doc = yjsDocRef.current;
    if (!doc || isRunning || !roomAuth) return;

    const sourceCode = doc.getText("code").toString();
    const currentStdin = doc.getText("stdin").toString();
    const activeLang =
      (doc.getMap<string | boolean>("roomState").get("language") as string) ||
      language;

    if (!sourceCode.trim()) {
      setNotice("Write some code before running.");
      return;
    }

    setIsRunning(true);
    setRunningBy(name);
    socketRef.current?.emit("code:running", { language: activeLang });

    try {
      const response = await fetch("/api/execute", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${roomAuth.token}`,
        },
        body: JSON.stringify({
          sourceCode,
          language: activeLang,
          stdin: currentStdin,
        }),
      });

      const payload = (await response.json()) as ExecutionResult & { error?: string };
      const finalResult: ExecutionResult =
        typeof payload.statusId === "number"
          ? { ...payload, ranBy: name }
          : {
              ok: false,
              language: activeLang,
              statusId: 0,
              statusDescription:
                response.status === 429 ? "Rate Limited" : "Request Error",
              stdout: "",
              stderr: "",
              compileOutput: "",
              message: "",
              exitCode: null,
              exitSignal: null,
              time: null,
              memory: null,
              ranAt: new Date().toISOString(),
              ranBy: name,
              error: payload.error || `Request failed (${response.status}).`,
            };

      setExecutionResult(finalResult);
      if (typeof payload.statusId === "number") {
        socketRef.current?.emit("code:result", finalResult);
      }
    } catch (runError) {
      const errorResult: ExecutionResult = {
        ok: false,
        language: activeLang,
        statusId: 0,
        statusDescription: "Network Error",
        stdout: "",
        stderr: "",
        compileOutput: "",
        message: "",
        exitCode: null,
        exitSignal: null,
        time: null,
        memory: null,
        ranAt: new Date().toISOString(),
        ranBy: name,
        error:
          runError instanceof Error
            ? runError.message
            : "Failed to reach code execution API.",
      };
      setExecutionResult(errorResult);
    } finally {
      setIsRunning(false);
      setRunningBy(null);
    }
  }, [isRunning, language, name, roomAuth]);

  async function endSession() {
    if (!roomAuth || endingSession) return;
    hasTerminatedRef.current = true;
    setEndingSession(true);
    stopRecording();

    await prepareSessionReport(roomAuth);
    await flushPendingDurationRef.current(true);
    if (isInterviewerRef.current) {
      const latestSummary = (await refreshSummaryRef.current()) ?? roomSummaryRef.current;
      if (latestSummary) setFinalSummary(latestSummary);
    }

    const codeSnapshot = yjsDocRef.current?.getText("code").toString() ?? "";
    const activeLanguage =
      (yjsDocRef.current?.getMap<string | boolean>("roomState").get("language") as string) ||
      language;

    try {
      await fetch(`/api/rooms/${encodeURIComponent(roomId)}/end`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${roomAuth.token}`,
        },
        body: JSON.stringify({ codeSnapshot, language: activeLanguage }),
      });
    } catch {
      // Socket room:end also persists & closes
    }

    releaseSystemKeyboardLock();
    setKeyboardLockState("inactive");
    socketRef.current?.emit("room:end");
    clearStoredRoomAuth(roomId);
    teardownYjs();
    closePeers();
    stopMedia();
    socketRef.current?.disconnect();

    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }

    setEndedMessage(`Session ended by ${name}.`);
    setAuthPhase("ended");
    setEndingSession(false);
  }

  async function copySessionId() {
    const ok = await copyRoomText(roomId);
    if (!ok) {
      setError(`Could not access clipboard. Session ID: ${roomId}`);
      return;
    }
    setSessionIdCopied(true);
    setNotice(`Session ID copied: ${roomId}`);
    setTimeout(() => {
      setSessionIdCopied(false);
      setNotice((current) =>
        current === `Session ID copied: ${roomId}` ? "" : current,
      );
    }, 2500);
  }

  function leaveRoom() {
    hasTerminatedRef.current = true;
    stopRecording();
    void flushPendingDurationRef.current(true);
    releaseSystemKeyboardLock();
    setKeyboardLockState("inactive");
    teardownYjs();
    closePeers();
    stopMedia();
    socketRef.current?.disconnect();
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    }
    router.push("/");
  }

  if (authPhase === "checking") {
    return (
      <main className="landing">
        <section className="panel">
          <p className="eyebrow">INTERVIEW ROOM</p>
          <h1>Verifying room…</h1>
          <p className="muted">Checking session access for room {roomId}.</p>
        </section>
      </main>
    );
  }

  if (authPhase === "unavailable" || authPhase === "ended") {
    const summaryToShow = isInterviewer ? (finalSummary ?? roomSummary) : null;
    const endedClipboardEvents = summaryToShow
      ? summaryToShow.events
          .filter((ev) => ev.eventType === "copy_paste")
          .slice()
          .reverse()
      : [];
    return (
      <main className="landing">
        <section className="panel" style={{ maxWidth: summaryToShow ? "640px" : undefined }}>
          <p className="eyebrow">INTERVIEW ROOM</p>
          <h1>{authPhase === "ended" ? "Session ended" : "Room unavailable"}</h1>
          <p className="muted">{endedMessage || "This room is no longer active."}</p>
          {authPhase === "ended" && (isInterviewer || getSessionReportToken(roomId)) && (
            <p>
              <Link href={"/room/" + encodeURIComponent(roomId) + "/report"}>View session report</Link>
            </p>
          )}

          {authPhase === "ended" && isInterviewer && (recording.hasDownload || recording.finishing || recording.message) && (
            <InterviewRecordingControls
              recording={recording} isInterviewer
              peerId={null} localStream={null} remoteStream={null}
            />
          )}

          {authPhase === "ended" && isInterviewer && summaryToShow && (
            <div className="integrity-summary-card" style={{ marginTop: "16px" }}>
              <div className="integrity-card-header">
                <span>Session Event Log Summary</span>
                <span className="muted" style={{ fontSize: "11px" }}>
                  {summaryToShow.events.length} events
                </span>
              </div>
              <div className="integrity-metrics-grid">
                <div className="integrity-metric-item">
                  <span className="integrity-metric-label">Alt+Tab / Focus</span>
                  <strong className="integrity-metric-value">
                    {summaryToShow.totals.altTabCount}
                  </strong>
                </div>
                <div className="integrity-metric-item">
                  <span className="integrity-metric-label">Fullscreen Exits</span>
                  <strong className="integrity-metric-value">
                    {summaryToShow.totals.fullscreenExitCount}
                  </strong>
                </div>
                <div className="integrity-metric-item">
                  <span className="integrity-metric-label">Outside Fullscreen</span>
                  <strong className="integrity-metric-value">
                    {summaryToShow.totals.fullscreenExitSeconds}s
                  </strong>
                </div>
                <div className="integrity-metric-item">
                  <span className="integrity-metric-label">Copy / Paste</span>
                  <strong className="integrity-metric-value">
                    {summaryToShow.totals.copyPasteCount}
                  </strong>
                </div>
              </div>

              {summaryToShow.byParticipant.length > 0 && (
                <div className="integrity-participant-list">
                  {summaryToShow.byParticipant.map((p) => (
                    <div key={p.participantId} className="integrity-participant-row">
                      <span>{p.participantName}</span>
                      <span className="muted">
                        Alt+Tab {p.altTabCount} · FS Exits {p.fullscreenExitCount} (
                        {p.fullscreenExitSeconds}s) · Copy/Paste {p.copyPasteCount}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {endedClipboardEvents.length > 0 && (
                <div className="integrity-clipboard-list">
                  <div className="integrity-clipboard-heading">
                    Captured Copy / Cut / Paste Content
                  </div>
                  {endedClipboardEvents.map((ev) => {
                    const text =
                      typeof ev.metadata?.text === "string" ? ev.metadata.text : "";
                    const action = String(ev.metadata?.action || "clipboard").toUpperCase();
                    const textLen =
                      typeof ev.metadata?.textLength === "number"
                        ? ev.metadata.textLength
                        : text.length;
                    return (
                      <div key={ev.id} className="integrity-clipboard-entry">
                        <div className="integrity-clipboard-meta">
                          <span>
                            <strong>{ev.participantName}</strong> · {action} ({textLen}{" "}
                            chars{ev.metadata?.truncated ? ", truncated" : ""})
                          </span>
                          <span className="integrity-timeline-time">
                            {new Date(ev.createdAt).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                        </div>
                        <pre className="integrity-clipboard-pre">
                          {text || "(empty / no text payload)"}
                        </pre>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            className="primary-button"
            style={{ width: "100%", marginTop: "16px" }}
            onClick={() => router.push("/")}
          >
            Back to home
          </button>
        </section>
      </main>
    );
  }

  if (authPhase === "password_prompt") {
    return (
      <main className="landing">
        <section className="panel landing-panel">
          <p className="eyebrow">PRIVATE ROOM</p>
          <h1>Enter room password</h1>
          <p className="muted">
            Room <span className="room-id-pill">{roomId}</span>
          </p>

          <form onSubmit={(e) => void handleGateSubmit(e)} className="room-form">
            <label htmlFor="gate-name">Your name</label>
            <input
              id="gate-name"
              autoComplete="name"
              maxLength={60}
              placeholder="e.g. Alex"
              value={gateName}
              onChange={(event) => {
                setGateName(event.target.value);
                setGateError("");
              }}
            />

            <label htmlFor="gate-password">Room password</label>
            <input
              id="gate-password"
              type="password"
              autoComplete="current-password"
              maxLength={128}
              placeholder="Enter password shared by host"
              value={gatePassword}
              onChange={(event) => {
                setGatePassword(event.target.value);
                setGateError("");
              }}
            />

            <button
              type="submit"
              className="primary-button"
              disabled={gateSubmitting}
            >
              {gateSubmitting ? "Verifying…" : "Join interview"}
            </button>

            {gateError && (
              <p className="error-message" role="alert">
                {gateError}
              </p>
            )}
          </form>
        </section>
      </main>
    );
  }

  if (authPhase === "authorized" && !isFullscreenActive) {
    return (
      <main className="landing">
        <section className="panel landing-panel fullscreen-gate">
          <p className="eyebrow">SESSION SETUP & INTEGRITY</p>
          <h1>Camera, Mic & Voice Check</h1>
          <p className="muted">
            Welcome, <strong>{name}</strong>. Before beginning the session, enable your devices and verify your microphone volume.
          </p>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px",
              marginTop: "12px",
            }}
          >
            <span className="room-id-pill">Session ID: {roomId}</span>
            <button
              type="button"
              className="secondary-button compact"
              onClick={() => void copySessionId()}
            >
              {sessionIdCopied ? "Copied!" : "Copy Session ID"}
            </button>
          </div>

          {localStream && (
            <div style={{ margin: "16px 0", textAlign: "center" }}>
              <div
                style={{
                  width: "100%",
                  height: "160px",
                  borderRadius: "8px",
                  overflow: "hidden",
                  background: "#000",
                  border: "1px solid #303136",
                }}
              >
                <PreviewVideo stream={localStream} />
              </div>

              {/* Mic Volume Threshold Check */}
              <div className="mic-check-box">
                <div className="mic-check-header">
                  <span>🎙️ Mic Check (&gt; {MIC_VOLUME_THRESHOLD}% Volume)</span>
                  <span
                    style={{
                      color: currentVolume > MIC_VOLUME_THRESHOLD ? "#22c55e" : "#a4a6ad",
                      fontWeight: 700,
                    }}
                  >
                    {currentVolume}%
                  </span>
                </div>

                <div className="volume-meter-wrapper">
                  <div
                    className={`volume-meter-fill ${currentVolume > MIC_VOLUME_THRESHOLD || peakVolume > MIC_VOLUME_THRESHOLD ? "threshold-reached" : ""}`}
                    style={{ width: `${Math.min(100, currentVolume)}%` }}
                  />
                  <div
                    className="volume-threshold-line"
                    title={`Above ${MIC_VOLUME_THRESHOLD}% Threshold`}
                  />
                  <span className="volume-threshold-label">{MIC_VOLUME_THRESHOLD}% Target</span>
                </div>

                <div className="mic-check-status-row">
                  <span>Current: {currentVolume}%</span>
                  <span>Peak: {peakVolume}%</span>
                </div>

                <div className="mic-check-items">
                  <div className={`mic-check-item ${micCheckPassed ? "done" : ""}`}>
                    <span>{micCheckPassed ? "✅" : "⭕"}</span>
                    <span>
                      {micCheckPassed
                        ? `Mic volume verified (Peak: ${peakVolume}% > ${MIC_VOLUME_THRESHOLD}%)`
                        : `Speak into your mic above ${MIC_VOLUME_THRESHOLD}% volume (Peak: ${peakVolume}%)`}
                    </span>
                  </div>
                </div>

                {micCheckPassed && (
                  <p
                    style={{
                      color: "#86efac",
                      fontSize: "12px",
                      marginTop: "10px",
                      fontWeight: 600,
                    }}
                  >
                    🎉 Microphone verified! You may now enter fullscreen and begin.
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="fullscreen-warning-box">
            {isInterviewer ? (
              <>
                <p><strong>Interviewer Mode:</strong></p>
                <ul>
                  <li>
                    <strong>Host Controls:</strong> Fullscreen, clipboard, and tab-switch restrictions are not enforced on your side.
                  </li>
                  <li>
                    <strong>Live Activity Monitoring:</strong> You will see real-time interviewee event logs (Alt+Tab, fullscreen exits, time outside fullscreen, and copy/paste attempts) inside the room sidebar.
                  </li>
                </ul>
              </>
            ) : (
              <>
                <p><strong>Session Rules:</strong></p>
                <ul>
                  <li>
                    <strong>Camera &amp; Mic Locked:</strong> Your camera and microphone will remain active continuously. There is no option to mute or disable them.
                  </li>
                  <li>
                    <strong>Strict Fullscreen:</strong> Exiting fullscreen will prompt you to re-enter fullscreen to continue.
                  </li>
                  <li>
                    <strong>Room Clipboard:</strong> Copy, cut, and paste within the room. Text from other apps or tabs cannot be pasted here.
                  </li>
                  <li>
                    <strong>Activity after an event:</strong> After a detected tab switch or blocked paste, the report records editor line changes and code run times for up to one minute.
                  </li>
                  <li>
                    <strong>No Alt+Tab / Window Switching:</strong> System keyboard lock (in Chrome/Edge) intercepts Alt+Tab, and switching away from this window pauses the session.
                  </li>
                </ul>
              </>
            )}
          </div>

          {gateError && (
            <p className="error-message" role="alert" style={{ marginTop: "12px" }}>
              {gateError}
            </p>
          )}

          <button
            type="button"
            className="primary-button"
            style={{ width: "100%", marginTop: "20px" }}
            disabled={enablingMedia || (Boolean(localStream) && !micCheckPassed)}
            onClick={() => void startSessionWithMediaAndFullscreen()}
          >
            {enablingMedia
              ? "Activating devices…"
              : !localStream
              ? "1. Enable Camera & Mic"
              : !micCheckPassed
              ? `Speak into mic (Peak: ${peakVolume}% / >${MIC_VOLUME_THRESHOLD}%)`
              : isInterviewer
              ? "2. Enter Interview Room"
              : "2. Enter Fullscreen & Begin Session"}
          </button>
        </section>
      </main>
    );
  }

  return (
    <main className="workspace-page">
      <header className="workspace-header">
        <div className="workspace-title">
          <p className="eyebrow">INTERVIEW ROOM</p>
          <div className="workspace-heading-row">
            <h1>{name}&apos;s session</h1>
            <span className="room-id-pill">Room: {roomId}</span>
            {remainingLabel && (
              <span className="room-id-pill">{remainingLabel}</span>
            )}
          </div>
        </div>

        <div className="header-actions">
          <span className={`status-pill ${status === "Connected" ? "connected" : ""}`}>
            {status}
          </span>
          <span
            className="integrity-active-pill"
            title={
              isInterviewer
                ? "Interviewer Host: Viewing live interviewee activity logs"
                : keyboardLockState === "locked"
                  ? "Strict Fullscreen, Locked Media, Room Clipboard & OS-level Alt+Tab Keyboard Lock Enforced"
                  : "Strict Fullscreen, Locked Media, Anti-Clipboard & Window-Switch Guard Enforced"
            }
          >
            {isInterviewer
              ? "👁️ Interviewer (Host)"
              : keyboardLockState === "locked"
                ? "🔒 Strict Integrity + Alt+Tab Lock"
                : "🔒 Strict Integrity (Switch Guard)"}
          </span>
          <button
            type="button"
            className="secondary-button compact"
            onClick={() => void copySessionId()}
          >
            {sessionIdCopied ? "Copied!" : "Copy Session ID"}
          </button>
          <button
            type="button"
            className="secondary-button compact"
            onClick={leaveRoom}
          >
            Leave
          </button>
          <button
            type="button"
            className="danger-button compact"
            disabled={endingSession}
            onClick={() => void endSession()}
          >
            {endingSession ? "Ending…" : "End Session"}
          </button>
        </div>
      </header>

      {error && (
        <p className="banner-message error" role="alert">
          {error}
        </p>
      )}
      {!error && notice && (
        <p className="banner-message info" role="status">
          {notice}
        </p>
      )}

      <InterviewRecordingControls
        recording={recording} isInterviewer={isInterviewer}
        peerId={recordingPeer?.id ?? null} localStream={localStream}
        remoteStream={recordingPeer ? (remoteStreams[recordingPeer.id] ?? null) : null}
      />

      <div className="workspace-grid">
        <div className="ide-column">
          <CollaborativeEditor
            doc={yjsSession?.doc ?? null}
            awareness={yjsSession?.awareness ?? null}
            language={language}
            localName={name}
            isRunning={isRunning}
            allowClipboard={isInterviewer}
            onRegisterClipboardTarget={(getTarget) => {
              editorClipboardTargetRef.current = getTarget;
            }}
            onLanguageChange={handleLanguageChange}
            onRunCode={() => void handleRunCode()}
          />
          <ExecutionPanel
            stdin={stdin}
            onStdinChange={handleStdinChange}
            result={executionResult}
            isRunning={isRunning}
            runningBy={runningBy}
            allowClipboard={isInterviewer}
            onClearOutput={() => setExecutionResult(null)}
          />
        </div>

        <aside className="media-sidebar" aria-label="Video call and controls">
          <div className="sidebar-video-list">
            <VideoTile stream={localStream} label={`${name} (you)`} muted />
            {participants
              .filter((participant) => participant.id !== myId)
              .map((participant) => (
                <VideoTile
                  key={participant.id}
                  stream={remoteStreams[participant.id] ?? null}
                  label={participant.name}
                />
              ))}
            {participants.filter((participant) => participant.id !== myId).length === 0 && (
              <div className="waiting-peer-card">
                <p className="muted">Waiting for the other participant to join…</p>
              </div>
            )}
          </div>

          <footer className="sidebar-controls">
            {isInterviewer && (() => {
              const latestClipboardEvent = recentEvents.find(
                (ev) => ev.eventType === "copy_paste",
              );
              const latestClipText =
                typeof latestClipboardEvent?.metadata?.text === "string"
                  ? latestClipboardEvent.metadata.text
                  : "";
              const latestClipAction = String(
                latestClipboardEvent?.metadata?.action || "clipboard",
              ).toUpperCase();
              const latestClipLen =
                typeof latestClipboardEvent?.metadata?.textLength === "number"
                  ? latestClipboardEvent.metadata.textLength
                  : latestClipText.length;

              return (
                <div className="integrity-summary-card">
                  <div className="integrity-card-header">
                    <span>Interviewee Event Log</span>
                    <button
                      type="button"
                      className="integrity-toggle-btn"
                      onClick={() => setShowEventTimeline((v) => !v)}
                    >
                      {showEventTimeline
                        ? "Hide Log"
                        : `Log (${roomSummary?.events.length ?? 0})`}
                    </button>
                  </div>
                  {isIntervieweeOutsideFullscreen && (
                    <p className="error-message" style={{ margin: 0, fontSize: "11px" }}>
                      Interviewee is currently outside fullscreen
                    </p>
                  )}
                  <div className="integrity-metrics-grid">
                    <div className="integrity-metric-item">
                      <span className="integrity-metric-label">Alt+Tab</span>
                      <strong className="integrity-metric-value">
                        {observedTotals.altTabCount}
                      </strong>
                    </div>
                    <div className="integrity-metric-item">
                      <span className="integrity-metric-label">FS Exits</span>
                      <strong className="integrity-metric-value">
                        {observedTotals.fullscreenExitCount}
                      </strong>
                    </div>
                    <div className="integrity-metric-item">
                      <span className="integrity-metric-label">Outside FS</span>
                      <strong className="integrity-metric-value">
                        {observedTotals.fullscreenExitSeconds}s
                      </strong>
                    </div>
                    <div className="integrity-metric-item">
                      <span className="integrity-metric-label">Copy / Paste</span>
                      <strong className="integrity-metric-value">
                        {observedTotals.copyPasteCount}
                      </strong>
                    </div>
                  </div>

                  {latestClipboardEvent && (
                    <div className="integrity-clipboard-entry">
                      <div className="integrity-clipboard-meta">
                        <span>
                          Latest {latestClipAction} ({latestClipLen} chars
                          {latestClipboardEvent.metadata?.truncated
                            ? ", truncated"
                            : ""}
                          )
                        </span>
                        <span className="integrity-timeline-time">
                          {new Date(
                            latestClipboardEvent.createdAt,
                          ).toLocaleTimeString([], {
                            hour: "2-digit",
                            minute: "2-digit",
                            second: "2-digit",
                          })}
                        </span>
                      </div>
                      <pre className="integrity-clipboard-pre">
                        {latestClipText || "(empty / no text payload)"}
                      </pre>
                    </div>
                  )}

                  {showEventTimeline && (
                    <div className="integrity-timeline">
                      {recentEvents.length === 0 ? (
                        <p className="muted" style={{ fontSize: "11px", margin: 0 }}>
                          No interviewee events logged yet.
                        </p>
                      ) : (
                        recentEvents.slice(0, 12).map((ev) => {
                          const clipText =
                            ev.eventType === "copy_paste" &&
                            typeof ev.metadata?.text === "string"
                              ? ev.metadata.text
                              : "";
                          return (
                            <div key={ev.id} className="integrity-timeline-item">
                              <div className="integrity-timeline-row">
                                <span className="integrity-timeline-label">
                                  <strong>{ev.participantName}:</strong>{" "}
                                  {formatEventLabel(ev)}
                                </span>
                                <span className="integrity-timeline-time">
                                  {new Date(ev.createdAt).toLocaleTimeString([], {
                                    hour: "2-digit",
                                    minute: "2-digit",
                                    second: "2-digit",
                                  })}
                                </span>
                              </div>
                              {clipText && (
                                <pre className="integrity-clipboard-pre compact">
                                  {clipText}
                                </pre>
                              )}
                            </div>
                          );
                        })
                      )}
                    </div>
                  )}
                </div>
              );
            })()}

            <div
              className="media-enforced-indicator"
              title="Camera and microphone are strictly enforced for interview integrity and cannot be disabled"
            >
              <span className="media-status-dot" />
              <span>Camera &amp; Mic Active (Locked)</span>
            </div>
          </footer>
        </aside>
      </div>

      {!isInterviewer && (showFullscreenOverlay || showFocusLossOverlay) && (
        <div className="fullscreen-overlay-backdrop">
          <div className="panel fullscreen-overlay-card">
            <p
              className="eyebrow"
              style={{ color: showFocusLossOverlay ? "#ef4444" : "#f59e0b" }}
            >
              {showFocusLossOverlay
                ? "WINDOW / TAB SWITCH BLOCKED"
                : "FULLSCREEN REQUIRED"}
            </p>
            <h2 style={{ margin: "10px 0 8px", fontSize: "22px" }}>
              {showFocusLossOverlay
                ? "Focus Left Interview Window"
                : "Fullscreen Exited"}
            </h2>
            <p className="muted" style={{ fontSize: "14px", lineHeight: "1.5" }}>
              {showFocusLossOverlay
                ? "Alt+Tab and switching to other tabs or applications are not allowed during the interview. Return to fullscreen to continue."
                : "You have exited fullscreen mode. Please re-enter fullscreen to continue your interview."}
            </p>
            <button
              type="button"
              className="primary-button"
              style={{ width: "100%", marginTop: "18px" }}
              onClick={() => void reenterFullscreen()}
            >
              {showFocusLossOverlay
                ? "Return to Fullscreen & Lock Keyboard"
                : "Re-enter Fullscreen & Continue"}
            </button>
          </div>
        </div>
      )}
    </main>
  );
}

function PreviewVideo({ stream }: { stream: MediaStream }) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current && videoRef.current.srcObject !== stream) {
      videoRef.current.srcObject = stream;
    }
  }, [stream]);

  return (
    <video
      ref={videoRef}
      autoPlay
      playsInline
      muted
      style={{
        width: "100%",
        height: "100%",
        objectFit: "cover",
        transform: "scaleX(-1)",
      }}
    />
  );
}

function VideoTile({
  stream,
  label,
  muted = false,
}: {
  stream: MediaStream | null;
  label: string;
  muted?: boolean;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    if (videoRef.current && videoRef.current.srcObject !== stream) {
      videoRef.current.srcObject = stream;
    }
  }, [stream]);

  return (
    <article className="video-tile">
      <video ref={videoRef} autoPlay playsInline muted={muted} />
      {!stream
        ?.getVideoTracks()
        .some((track) => track.readyState === "live" && track.enabled) && (
        <div className="video-placeholder">{label}</div>
      )}
      <span className="video-label">{label}</span>
    </article>
  );
}
