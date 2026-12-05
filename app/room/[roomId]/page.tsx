"use client";

import { Check, Circle } from "lucide-react";
import ThemeSwitch from "@/components/ThemeSwitch";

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
      <div className="flex min-h-[280px] items-center justify-center rounded-xl border border-edge bg-tint text-sm font-medium text-secondary">
        Loading collaborative editor…
      </div>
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

    if (!micCheckPassed) {
      setGateError(
        `Microphone check required: Speak into your microphone so volume goes above ${MIC_VOLUME_THRESHOLD}% to unlock the session.`,
      );
      setEnablingMedia(false);
      return;
    }

    if (isInterviewer) {
      hasTerminatedRef.current = false;
      setShowFocusLossOverlay(false);
      setIsFullscreenActive(true);
      setEnablingMedia(false);
      return;
    }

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

  const primaryBtnClass =
    "inline-flex h-11 items-center justify-center rounded-full bg-action px-6 text-sm font-medium text-on-action shadow-xs transition hover:bg-action-hover disabled:cursor-not-allowed disabled:opacity-45";
  const secondaryBtnClass =
    "inline-flex items-center justify-center rounded-full border border-edge bg-panel px-4 py-2 text-sm font-medium text-copy shadow-2xs transition hover:border-edge hover:bg-tint";
  const pillClass =
    "inline-flex items-center rounded-full border border-edge bg-tint px-3 py-1 font-mono text-xs font-medium text-secondary";

  if (authPhase === "checking") {
    return (
      <main className="relative flex min-h-screen items-center justify-center bg-canvas px-6 py-12 text-copy">
        <div className="fixed top-5 right-5 z-20">
          <ThemeSwitch />
        </div>
        <section className="w-full max-w-md rounded-2xl border border-edge bg-panel p-8 shadow-sm">
          <p className="font-mono text-xs font-semibold tracking-widest text-link uppercase">
            INTERVIEW ROOM
          </p>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-copy">
            Verifying room…
          </h1>
          <p className="mt-2 text-sm text-secondary">
            Checking session access for room{" "}
            <span className="font-mono text-copy">{roomId}</span>.
          </p>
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
      <main className="relative flex min-h-screen items-center justify-center bg-canvas px-6 py-12 text-copy">
        <div className="fixed top-5 right-5 z-20">
          <ThemeSwitch />
        </div>
        <section
          className={`w-full rounded-2xl border border-edge bg-panel p-8 shadow-sm ${
            summaryToShow ? "max-w-2xl" : "max-w-md"
          }`}
        >
          <p className="font-mono text-xs font-semibold tracking-widest text-link uppercase">
            INTERVIEW ROOM
          </p>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-copy">
            {authPhase === "ended" ? "Session ended" : "Room unavailable"}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-secondary">
            {endedMessage || "This room is no longer active."}
          </p>

          {authPhase === "ended" && (isInterviewer || getSessionReportToken(roomId)) && (
            <p className="mt-3">
              <Link
                href={"/room/" + encodeURIComponent(roomId) + "/report"}
                className="text-sm font-medium text-link underline underline-offset-4 hover:text-link"
              >
                View session report
              </Link>
            </p>
          )}

          {authPhase === "ended" &&
            isInterviewer &&
            (recording.hasDownload || recording.finishing || recording.message) && (
              <div className="mt-4">
                <InterviewRecordingControls
                  recording={recording}
                  isInterviewer
                  peerId={null}
                  localStream={null}
                  remoteStream={null}
                />
              </div>
            )}

          {authPhase === "ended" && isInterviewer && summaryToShow && (
            <div className="mt-5 rounded-xl border border-edge bg-tint p-4">
              <div className="flex items-center justify-between border-b border-edge pb-3">
                <span className="text-xs font-semibold tracking-wide text-copy uppercase">
                  Session Event Log Summary
                </span>
                <span className="font-mono text-xs text-secondary">
                  {summaryToShow.events.length} events
                </span>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                <div className="rounded-lg border border-edge bg-panel p-3">
                  <span className="block text-[11px] font-medium text-secondary">
                    Alt+Tab / Focus
                  </span>
                  <strong className="mt-0.5 block font-mono text-base text-copy">
                    {summaryToShow.totals.altTabCount}
                  </strong>
                </div>
                <div className="rounded-lg border border-edge bg-panel p-3">
                  <span className="block text-[11px] font-medium text-secondary">
                    Fullscreen Exits
                  </span>
                  <strong className="mt-0.5 block font-mono text-base text-copy">
                    {summaryToShow.totals.fullscreenExitCount}
                  </strong>
                </div>
                <div className="rounded-lg border border-edge bg-panel p-3">
                  <span className="block text-[11px] font-medium text-secondary">
                    Outside Fullscreen
                  </span>
                  <strong className="mt-0.5 block font-mono text-base text-copy">
                    {summaryToShow.totals.fullscreenExitSeconds}s
                  </strong>
                </div>
                <div className="rounded-lg border border-edge bg-panel p-3">
                  <span className="block text-[11px] font-medium text-secondary">
                    Copy / Paste
                  </span>
                  <strong className="mt-0.5 block font-mono text-base text-copy">
                    {summaryToShow.totals.copyPasteCount}
                  </strong>
                </div>
              </div>

              {summaryToShow.byParticipant.length > 0 && (
                <div className="mt-3 divide-y divide-edge rounded-lg border border-edge bg-panel">
                  {summaryToShow.byParticipant.map((p) => (
                    <div
                      key={p.participantId}
                      className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
                    >
                      <span className="font-medium text-copy">{p.participantName}</span>
                      <span className="font-mono text-secondary">
                        Alt+Tab {p.altTabCount} · FS Exits {p.fullscreenExitCount} (
                        {p.fullscreenExitSeconds}s) · Copy/Paste {p.copyPasteCount}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {endedClipboardEvents.length > 0 && (
                <div className="mt-3 space-y-2">
                  <div className="text-xs font-semibold text-secondary">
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
                      <div
                        key={ev.id}
                        className="rounded-lg border border-edge bg-panel p-3"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="text-secondary">
                            <strong className="text-copy">{ev.participantName}</strong> ·{" "}
                            <span className="font-mono font-medium text-link">{action}</span>{" "}
                            ({textLen} chars
                            {ev.metadata?.truncated ? ", truncated" : ""})
                          </span>
                          <span className="font-mono text-[11px] text-secondary">
                            {new Date(ev.createdAt).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                        </div>
                        <pre className="mt-2 overflow-x-auto rounded-md border border-edge bg-tint p-2.5 font-mono text-xs text-copy">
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
            className={`${primaryBtnClass} mt-6 w-full`}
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
      <main className="relative flex min-h-screen items-center justify-center bg-canvas px-6 py-12 text-copy">
        <div className="fixed top-5 right-5 z-20">
          <ThemeSwitch />
        </div>
        <section className="w-full max-w-md rounded-2xl border border-edge bg-panel p-8 shadow-sm">
          <p className="font-mono text-xs font-semibold tracking-widest text-link uppercase">
            PRIVATE ROOM
          </p>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-copy">
            Enter room password
          </h1>
          <p className="mt-2 flex items-center gap-2 text-sm text-secondary">
            <span>Room</span>
            <span className={pillClass}>{roomId}</span>
          </p>

          <form onSubmit={(e) => void handleGateSubmit(e)} className="mt-6 space-y-4">
            <div>
              <label
                htmlFor="gate-name"
                className="mb-1.5 block text-xs font-semibold tracking-wide text-secondary uppercase"
              >
                Your name
              </label>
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
                className="w-full rounded-xl border border-edge bg-panel px-3.5 py-2.5 text-sm text-copy placeholder:text-secondary focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="gate-password"
                className="mb-1.5 block text-xs font-semibold tracking-wide text-secondary uppercase"
              >
                Room password
              </label>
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
                className="w-full rounded-xl border border-edge bg-panel px-3.5 py-2.5 text-sm text-copy placeholder:text-secondary focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 focus:outline-none"
              />
            </div>

            <button
              type="submit"
              className={`${primaryBtnClass} mt-2 w-full`}
              disabled={gateSubmitting}
            >
              {gateSubmitting ? "Verifying…" : "Join interview"}
            </button>

            {gateError && (
              <p
                role="alert"
                className="rounded-lg border border-alert-edge bg-alert-surface px-3.5 py-2.5 text-xs font-medium text-alert"
              >
                {gateError}
              </p>
            )}
          </form>
        </section>
      </main>
    );
  }

  if (authPhase === "authorized" && !isFullscreenActive) {
    const thresholdMet =
      currentVolume > MIC_VOLUME_THRESHOLD || peakVolume > MIC_VOLUME_THRESHOLD;

    return (
      <main className="relative flex min-h-screen items-center justify-center bg-canvas px-6 py-12 text-copy">
        <div className="fixed top-5 right-5 z-20">
          <ThemeSwitch />
        </div>
        <section className="w-full max-w-xl rounded-2xl border border-edge bg-panel p-8 shadow-sm">
          <p className="font-mono text-xs font-semibold tracking-widest text-link uppercase">
            SESSION SETUP &amp; INTEGRITY
          </p>
          <h1 className="mt-2 text-2xl font-bold tracking-tight text-copy">
            Camera, Mic &amp; Voice Check
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-secondary">
            Welcome, <strong className="font-semibold text-copy">{name}</strong>. Before
            beginning the session, enable your devices and verify your microphone volume.
          </p>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-edge bg-tint px-3.5 py-2.5">
            <span className="font-mono text-xs font-medium text-secondary">
              Session ID: {roomId}
            </span>
            <button
              type="button"
              className={`${secondaryBtnClass} px-3 py-1.5 text-xs`}
              onClick={() => void copySessionId()}
            >
              {sessionIdCopied ? "Copied!" : "Copy Session ID"}
            </button>
          </div>

          {localStream && (
            <div className="my-5 space-y-4">
              <div className="h-44 w-full overflow-hidden rounded-xl border border-edge bg-zinc-950">
                <PreviewVideo stream={localStream} />
              </div>

              {/* Mic Volume Threshold Check */}
              <div className="rounded-xl border border-edge bg-tint p-4">
                <div className="flex items-center justify-between text-xs font-semibold">
                  <span className="text-copy">
                    Mic Check (&gt; {MIC_VOLUME_THRESHOLD}% Volume)
                  </span>
                  <span
                    className={`font-mono ${
                      currentVolume > MIC_VOLUME_THRESHOLD
                        ? "text-link"
                        : "text-secondary"
                    }`}
                  >
                    {currentVolume}%
                  </span>
                </div>

                <div className="relative mt-2.5 h-2.5 w-full overflow-hidden rounded-full border border-edge bg-panel">
                  <div
                    className={`h-full transition-all duration-75 ${
                      thresholdMet ? "bg-blue-600" : "bg-amber-500"
                    }`}
                    style={{ width: `${Math.min(100, currentVolume)}%` }}
                  />
                  <div
                    className="absolute top-0 bottom-0 w-0.5 bg-zinc-900"
                    style={{ left: `${MIC_VOLUME_THRESHOLD}%` }}
                    title={`Above ${MIC_VOLUME_THRESHOLD}% Threshold`}
                  />
                </div>

                <div className="mt-2 flex items-center justify-between font-mono text-[11px] text-secondary">
                  <span>Current: {currentVolume}%</span>
                  <span>Target: &gt;{MIC_VOLUME_THRESHOLD}%</span>
                  <span>Peak: {peakVolume}%</span>
                </div>

                <div className="mt-3 flex items-center gap-2 text-xs font-medium">
                  {micCheckPassed ? (
                    <Check size={15} className="shrink-0 text-link" />
                  ) : (
                    <Circle size={15} className="shrink-0 text-alert" />
                  )}
                  <span className={micCheckPassed ? "text-copy" : "text-secondary"}>
                    {micCheckPassed
                      ? `Mic volume verified (Peak: ${peakVolume}% > ${MIC_VOLUME_THRESHOLD}%)`
                      : `Speak into your mic above ${MIC_VOLUME_THRESHOLD}% volume (Peak: ${peakVolume}%)`}
                  </span>
                </div>

                {micCheckPassed && (
                  <p className="mt-2 text-xs font-semibold text-link">
                    Microphone verified! You may now enter fullscreen and begin.
                  </p>
                )}
              </div>
            </div>
          )}

          <div className="mt-4 rounded-xl border border-edge bg-tint p-4 text-xs text-secondary">
            {isInterviewer ? (
              <>
                <p className="font-semibold text-copy">Interviewer Mode:</p>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 leading-relaxed">
                  <li>
                    <strong className="font-semibold text-copy">Host Controls:</strong>{" "}
                    Fullscreen, clipboard, and tab-switch restrictions are not enforced on your
                    side.
                  </li>
                  <li>
                    <strong className="font-semibold text-copy">
                      Live Activity Monitoring:
                    </strong>{" "}
                    You will see real-time interviewee event logs (Alt+Tab, fullscreen exits, time
                    outside fullscreen, and copy/paste attempts) inside the room sidebar.
                  </li>
                </ul>
              </>
            ) : (
              <>
                <p className="font-semibold text-copy">Session Rules:</p>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 leading-relaxed">
                  <li>
                    <strong className="font-semibold text-copy">
                      Camera &amp; Mic Locked:
                    </strong>{" "}
                    Your camera and microphone will remain active continuously. There is no option
                    to mute or disable them.
                  </li>
                  <li>
                    <strong className="font-semibold text-copy">Strict Fullscreen:</strong>{" "}
                    Exiting fullscreen will prompt you to re-enter fullscreen to continue.
                  </li>
                  <li>
                    <strong className="font-semibold text-copy">Room Clipboard:</strong> Copy,
                    cut, and paste within the room. Text from other apps or tabs cannot be pasted
                    here.
                  </li>
                  <li>
                    <strong className="font-semibold text-copy">
                      Activity after an event:
                    </strong>{" "}
                    After a detected tab switch or blocked paste, the report records editor line
                    changes and code run times for up to one minute.
                  </li>
                  <li>
                    <strong className="font-semibold text-copy">
                      No Alt+Tab / Window Switching:
                    </strong>{" "}
                    System keyboard lock (in Chrome/Edge) intercepts Alt+Tab, and switching away
                    from this window pauses the session.
                  </li>
                </ul>
              </>
            )}
          </div>

          {gateError && (
            <p
              role="alert"
              className="mt-4 rounded-lg border border-alert-edge bg-alert-surface px-3.5 py-2.5 text-xs font-medium text-alert"
            >
              {gateError}
            </p>
          )}

          <button
            type="button"
            className={`${primaryBtnClass} mt-6 w-full`}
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
    <main className="min-h-screen bg-canvas text-copy">
      <header className="sticky top-0 z-30 flex flex-wrap items-center justify-between gap-4 border-b border-edge bg-panel/95 px-6 py-3.5 backdrop-blur-xs">
        <div>
          <p className="font-mono text-[11px] font-semibold tracking-widest text-link uppercase">
            INTERVIEW ROOM
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-2.5">
            <h1 className="text-lg font-bold tracking-tight text-copy">
              {name}&apos;s session
            </h1>
            <span className={pillClass}>Room: {roomId}</span>
            {remainingLabel && <span className={pillClass}>{remainingLabel}</span>}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ThemeSwitch />
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 font-mono text-xs font-medium ${
              status === "Connected"
                ? "border-edge bg-tint text-link"
                : "border-edge bg-tint text-secondary"
            }`}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                status === "Connected" ? "bg-blue-600" : "bg-amber-500"
              }`}
            />
            {status}
          </span>

          <span
            className="inline-flex items-center rounded-full border border-edge bg-tint px-3 py-1 text-xs font-medium text-secondary"
            title={
              isInterviewer
                ? "Interviewer Host: Viewing live interviewee activity logs"
                : keyboardLockState === "locked"
                  ? "Strict Fullscreen, Locked Media, Room Clipboard & OS-level Alt+Tab Keyboard Lock Enforced"
                  : "Strict Fullscreen, Locked Media, Anti-Clipboard & Window-Switch Guard Enforced"
            }
          >
            {isInterviewer
              ? "Interviewer (Host)"
              : keyboardLockState === "locked"
                ? "Strict Integrity + Alt+Tab Lock"
                : "Strict Integrity (Switch Guard)"}
          </span>

          <button
            type="button"
            className={`${secondaryBtnClass} px-3 py-1.5 text-xs`}
            onClick={() => void copySessionId()}
          >
            {sessionIdCopied ? "Copied!" : "Copy Session ID"}
          </button>

          <button
            type="button"
            className={`${secondaryBtnClass} px-3 py-1.5 text-xs`}
            onClick={leaveRoom}
          >
            Leave
          </button>

          <button
            type="button"
            className="inline-flex items-center justify-center rounded-full bg-danger px-3.5 py-1.5 text-xs font-semibold text-white transition hover:brightness-90 disabled:cursor-not-allowed disabled:opacity-45"
            disabled={endingSession}
            onClick={() => void endSession()}
          >
            {endingSession ? "Ending…" : "End Session"}
          </button>
        </div>
      </header>

      {error && (
        <p
          role="alert"
          className="border-b border-alert-edge bg-alert-surface px-6 py-2.5 text-xs font-medium text-alert"
        >
          {error}
        </p>
      )}
      {!error && notice && (
        <p
          role="status"
          className="border-b border-edge bg-tint px-6 py-2.5 text-xs font-medium text-copy"
        >
          {notice}
        </p>
      )}

      <div className="px-6 pt-4">
        <InterviewRecordingControls
          recording={recording}
          isInterviewer={isInterviewer}
          peerId={recordingPeer?.id ?? null}
          localStream={localStream}
          remoteStream={recordingPeer ? (remoteStreams[recordingPeer.id] ?? null) : null}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 p-6 lg:grid-cols-[1fr_320px]">
        <div className="flex min-w-0 flex-col gap-5">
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

        <aside
          aria-label="Video call and controls"
          className="flex flex-col justify-between gap-4 rounded-2xl border border-edge bg-tint p-4"
        >
          <div className="space-y-3">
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
              <div className="flex min-h-[120px] items-center justify-center rounded-xl border border-dashed border-edge bg-panel p-4 text-center">
                <p className="text-xs text-secondary">
                  Waiting for the other participant to join…
                </p>
              </div>
            )}
          </div>

          <footer className="space-y-3 border-t border-edge pt-3">
            {isInterviewer &&
              (() => {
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
                  <div className="rounded-xl border border-edge bg-panel p-3.5 shadow-2xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-copy">
                        Interviewee Event Log
                      </span>
                      <button
                        type="button"
                        className="rounded-md border border-edge bg-tint px-2 py-1 font-mono text-[11px] font-medium text-secondary transition hover:bg-tint"
                        onClick={() => setShowEventTimeline((v) => !v)}
                      >
                        {showEventTimeline
                          ? "Hide Log"
                          : `Log (${roomSummary?.events.length ?? 0})`}
                      </button>
                    </div>

                    {isIntervieweeOutsideFullscreen && (
                      <p className="mt-2 rounded-md border border-alert-edge bg-alert-surface px-2.5 py-1.5 text-[11px] font-medium text-alert">
                        Interviewee is currently outside fullscreen
                      </p>
                    )}

                    <div className="mt-3 grid grid-cols-2 gap-2">
                      <div className="rounded-lg border border-edge bg-tint p-2">
                        <span className="block text-[10px] font-medium text-secondary">
                          Alt+Tab
                        </span>
                        <strong className="font-mono text-sm text-copy">
                          {observedTotals.altTabCount}
                        </strong>
                      </div>
                      <div className="rounded-lg border border-edge bg-tint p-2">
                        <span className="block text-[10px] font-medium text-secondary">
                          FS Exits
                        </span>
                        <strong className="font-mono text-sm text-copy">
                          {observedTotals.fullscreenExitCount}
                        </strong>
                      </div>
                      <div className="rounded-lg border border-edge bg-tint p-2">
                        <span className="block text-[10px] font-medium text-secondary">
                          Outside FS
                        </span>
                        <strong className="font-mono text-sm text-copy">
                          {observedTotals.fullscreenExitSeconds}s
                        </strong>
                      </div>
                      <div className="rounded-lg border border-edge bg-tint p-2">
                        <span className="block text-[10px] font-medium text-secondary">
                          Copy / Paste
                        </span>
                        <strong className="font-mono text-sm text-copy">
                          {observedTotals.copyPasteCount}
                        </strong>
                      </div>
                    </div>

                    {latestClipboardEvent && (
                      <div className="mt-3 rounded-lg border border-edge bg-tint p-2.5">
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="font-medium text-secondary">
                            Latest {latestClipAction} ({latestClipLen} chars
                            {latestClipboardEvent.metadata?.truncated
                              ? ", truncated"
                              : ""}
                            )
                          </span>
                          <span className="font-mono text-[10px] text-secondary">
                            {new Date(
                              latestClipboardEvent.createdAt,
                            ).toLocaleTimeString([], {
                              hour: "2-digit",
                              minute: "2-digit",
                              second: "2-digit",
                            })}
                          </span>
                        </div>
                        <pre className="mt-1.5 max-h-24 overflow-auto rounded border border-edge bg-panel p-2 font-mono text-[11px] text-copy">
                          {latestClipText || "(empty / no text payload)"}
                        </pre>
                      </div>
                    )}

                    {showEventTimeline && (
                      <div className="mt-3 max-h-60 space-y-2 overflow-y-auto border-t border-edge pt-2.5">
                        {recentEvents.length === 0 ? (
                          <p className="text-[11px] text-secondary">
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
                              <div
                                key={ev.id}
                                className="rounded-lg border border-edge bg-tint p-2"
                              >
                                <div className="flex items-start justify-between gap-2 text-[11px]">
                                  <span className="text-secondary">
                                    <strong className="font-semibold text-copy">
                                      {ev.participantName}:
                                    </strong>{" "}
                                    {formatEventLabel(ev)}
                                  </span>
                                  <span className="shrink-0 font-mono text-[10px] text-secondary">
                                    {new Date(ev.createdAt).toLocaleTimeString([], {
                                      hour: "2-digit",
                                      minute: "2-digit",
                                      second: "2-digit",
                                    })}
                                  </span>
                                </div>
                                {clipText && (
                                  <pre className="mt-1.5 overflow-x-auto rounded border border-edge bg-panel p-1.5 font-mono text-[10px] text-copy">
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
              className="flex items-center gap-2 rounded-xl border border-edge bg-panel px-3 py-2 text-xs font-medium text-secondary"
              title="Camera and microphone are strictly enforced for interview integrity and cannot be disabled"
            >
              <span className="h-2 w-2 shrink-0 rounded-full bg-blue-600" />
              <span>Camera &amp; Mic Active (Locked)</span>
            </div>
          </footer>
        </aside>
      </div>

      {!isInterviewer && (showFullscreenOverlay || showFocusLossOverlay) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-zinc-950/60 px-6 backdrop-blur-xs">
          <div className="w-full max-w-md rounded-2xl border border-edge bg-panel p-7 shadow-xl">
            <p className="font-mono text-xs font-semibold tracking-widest text-alert uppercase">
              {showFocusLossOverlay
                ? "WINDOW / TAB SWITCH BLOCKED"
                : "FULLSCREEN REQUIRED"}
            </p>
            <h2 className="mt-2 text-xl font-bold tracking-tight text-copy">
              {showFocusLossOverlay
                ? "Focus Left Interview Window"
                : "Fullscreen Exited"}
            </h2>
            <p className="mt-2 text-sm leading-relaxed text-secondary">
              {showFocusLossOverlay
                ? "Alt+Tab and switching to other tabs or applications are not allowed during the interview. Return to fullscreen to continue."
                : "You have exited fullscreen mode. Please re-enter fullscreen to continue your interview."}
            </p>
            <button
              type="button"
              className={`${primaryBtnClass} mt-5 w-full`}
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
      className="h-full w-full -scale-x-100 object-cover"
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

  const hasLiveVideo = Boolean(
    stream
      ?.getVideoTracks()
      .some((track) => track.readyState === "live" && track.enabled),
  );

  return (
    <article className="relative aspect-video w-full overflow-hidden rounded-xl border border-edge bg-zinc-900">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted={muted}
        className={`h-full w-full object-cover ${hasLiveVideo ? "block" : "hidden"}`}
      />
      {!hasLiveVideo && (
        <div className="flex h-full w-full items-center justify-center bg-tint px-4 text-center text-xs font-medium text-secondary">
          {label}
        </div>
      )}
      <span className="absolute bottom-2.5 left-2.5 rounded-full border border-edge/90 bg-panel/95 px-2.5 py-0.5 text-xs font-semibold text-copy shadow-2xs backdrop-blur-xs">
        {label}
      </span>
    </article>
  );
}