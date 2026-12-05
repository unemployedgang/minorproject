"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { Socket } from "socket.io-client";
import { canRecordInterview, recordInterview, type RecordingHandle } from "@/lib/interview-recording";
import type { ClientToServerEvents, RecordingAction, RecordingMessage, ServerToClientEvents } from "@/types/signaling";

type RoomSocket = Socket<ServerToClientEvents, ClientToServerEvents>;
type Consent = {
  requestId: string;
  peerId: string;
  phase: "requested" | "approved" | "recording";
};

export function useInterviewRecording(
  roomId: string,
  isInterviewer: boolean,
  socketRef: RefObject<RoomSocket | null>,
) {
  const [consent, setConsent] = useState<Consent | null>(null);
  const [download, setDownload] = useState<Blob | null>(null);
  const [finishing, setFinishing] = useState(false);
  const [message, setMessage] = useState("");
  const consentRef = useRef<Consent | null>(null);
  const recorderRef = useRef<RecordingHandle | null>(null);

  const updateConsent = useCallback((next: Consent | null) => {
    consentRef.current = next;
    setConsent(next);
  }, []);

  const send = useCallback((session: Consent, action: RecordingAction) => {
    const socket = socketRef.current;
    if (socket?.connected) {
      socket.emit("room:recording", { targetId: session.peerId, requestId: session.requestId, action });
    }
  }, [socketRef]);

  const stop = useCallback((notifyPeer = true, peerId?: string) => {
    const session = consentRef.current;
    if (!session || (peerId && session.peerId !== peerId)) return;
    if (notifyPeer) send(session, "stop");
    updateConsent(null);
    if (recorderRef.current) {
      setFinishing(true);
      recorderRef.current.stop();
    }
  }, [send, updateConsent]);

  const onMessage = useCallback(({ action, fromId, requestId }: RecordingMessage) => {
    const session = consentRef.current;
    if (action === "request" && !isInterviewer && !session) {
      setMessage("");
      updateConsent({ requestId, peerId: fromId, phase: "requested" });
      return;
    }
    if (!session || session.requestId !== requestId || session.peerId !== fromId) return;

    if (action === "stop") {
      stop(false);
    } else if (action === "decline" && isInterviewer && session.phase === "requested") {
      updateConsent(null);
      setMessage("The interviewee declined recording.");
    } else if (action === "allow" && isInterviewer && session.phase === "requested") {
      updateConsent({ ...session, phase: "approved" });
    } else if (action === "started" && !isInterviewer && session.phase === "approved") {
      updateConsent({ ...session, phase: "recording" });
    }
  }, [isInterviewer, stop, updateConsent]);

  const request = useCallback((peerId: string) => {
    if (!isInterviewer || !socketRef.current?.connected || consentRef.current || recorderRef.current || download) return;
    if (!canRecordInterview()) {
      setMessage("This browser does not support interview recording.");
      return;
    }

    const session: Consent = { requestId: crypto.randomUUID(), peerId, phase: "requested" };
    setMessage("");
    updateConsent(session);
    send(session, "request");
  }, [download, isInterviewer, send, socketRef, updateConsent]);

  const reply = useCallback((allow: boolean) => {
    const session = consentRef.current;
    if (isInterviewer || session?.phase !== "requested" || !socketRef.current?.connected) return;
    updateConsent(allow ? { ...session, phase: "approved" } : null);
    send(session, allow ? "allow" : "decline");
  }, [isInterviewer, send, socketRef, updateConsent]);

  const start = useCallback((local: MediaStream, remote: MediaStream) => {
    const session = consentRef.current;
    if (!isInterviewer || session?.phase !== "approved" || !socketRef.current?.connected) return;
    try {
      const handle = recordInterview(local, remote, ({ blob, limitReached }) => {
        if (recorderRef.current !== handle) return;
        recorderRef.current = null;
        if (consentRef.current?.requestId === session.requestId) {
          send(session, "stop");
          updateConsent(null);
        }
        setFinishing(false);
        setDownload(blob);
        setMessage(limitReached
          ? "Recording stopped at the browser storage limit."
          : blob ? "" : "The browser did not produce a recording.");
      });
      recorderRef.current = handle;
      updateConsent({ ...session, phase: "recording" });
      send(session, "started");
    } catch (error) {
      stop();
      setMessage(error instanceof Error ? error.message : "Recording could not start.");
    }
  }, [isInterviewer, send, socketRef, stop, updateConsent]);

  const downloadFile = useCallback(() => {
    if (!isInterviewer || !download) return;
    const url = URL.createObjectURL(download);
    const link = document.createElement("a");
    link.href = url;
    link.download = "interview-" + roomId + (download.type.startsWith("video/mp4") ? ".mp4" : ".webm");
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }, [download, isInterviewer, roomId]);

  useEffect(() => {
    return () => {
      consentRef.current = null;
      recorderRef.current?.discard();
      recorderRef.current = null;
      setConsent(null);
      setFinishing(false);
      setDownload(null);
      setMessage("");
    };
  }, [roomId]);

  return {
    consent, hasDownload: download !== null, finishing, message,
    onMessage, request, reply, start, stop, downloadFile,
  };
}
