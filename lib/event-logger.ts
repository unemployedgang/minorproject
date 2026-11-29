"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Socket } from "socket.io-client";
import { isTabSwitchShortcut } from "@/lib/keyboard-lock";
import {
  createEmptyIntegrityCounters,
  type IntegrityCounters,
  type IntegrityEventPayload,
  type IntegrityEventRecord,
  type ParticipantRole,
  type RoomIntegritySummary,
} from "@/types/integrity";
import type { ClientToServerEvents, ServerToClientEvents } from "@/types/signaling";

type RoomSocket = Socket<ServerToClientEvents, ClientToServerEvents>;

export interface UseEventLoggerOptions {
  enabled: boolean;
  role: ParticipantRole;
  roomId: string;
  token: string | null;
  socketRef: React.RefObject<Socket<ServerToClientEvents, ClientToServerEvents> | null>;
  isSuspendedRef?: React.RefObject<boolean>;
  getEditorSelectionText?: () => string;
  onAltTab?: () => void;
  onFullscreenExit?: () => void;
  onFullscreenEnter?: () => void;
  onCopyPasteAttempt?: (action: "copy" | "cut" | "paste") => void;
}

export interface UseEventLoggerResult {
  observedTotals: IntegrityCounters;
  roomSummary: RoomIntegritySummary | null;
  recentEvents: IntegrityEventRecord[];
  isIntervieweeOutsideFullscreen: boolean;
  refreshSummary: () => Promise<RoomIntegritySummary | null>;
  flushPendingDuration: (useKeepalive?: boolean) => Promise<void>;
  applyServerUpdate: (summary: RoomIntegritySummary) => void;
  copyWithNativeClipboard: (text: string) => Promise<boolean>;
  reportClipboardAttempt: (
    action: "copy" | "cut" | "paste",
    text: string,
    source?: "clipboard_event" | "shortcut" | "monaco",
  ) => void;
}

const MAX_CAPTURED_TEXT_LEN = 4000;

function getSelectedDomText(): string {
  if (typeof document === "undefined") return "";
  try {
    const activeEl = document.activeElement;
    if (
      activeEl instanceof HTMLInputElement ||
      activeEl instanceof HTMLTextAreaElement
    ) {
      if (!activeEl.classList.contains("inputarea")) {
        const start = activeEl.selectionStart ?? 0;
        const end = activeEl.selectionEnd ?? 0;
        if (end > start) {
          return activeEl.value.slice(start, end);
        }
      }
    }
    return window.getSelection()?.toString() ?? "";
  } catch {
    return window.getSelection()?.toString() ?? "";
  }
}

function getFullscreenElement(): Element | null {
  if (typeof document === "undefined") return null;
  return (
    document.fullscreenElement ||
    (document as unknown as { webkitFullscreenElement?: Element })
      .webkitFullscreenElement ||
    null
  );
}

/**
 * Finds the timestamp of any currently open fullscreen exit interval among logged events.
 */
function getOpenExitStartTimestamp(events: IntegrityEventRecord[]): number | null {
  const openByParticipant = new Map<string, number>();
  for (const ev of events) {
    if (ev.eventType === "fullscreen_exit") {
      if (!openByParticipant.has(ev.participantId)) {
        openByParticipant.set(ev.participantId, ev.createdAt);
      }
    } else if (
      ev.eventType === "fullscreen_enter" ||
      ev.eventType === "fullscreen_exit_duration"
    ) {
      openByParticipant.delete(ev.participantId);
    }
  }
  const firstOpen = openByParticipant.values().next();
  return firstOpen.done ? null : firstOpen.value;
}

export function useEventLogger({
  enabled,
  role,
  roomId,
  token,
  socketRef,
  isSuspendedRef,
  getEditorSelectionText,
  onAltTab,
  onFullscreenExit,
  onFullscreenEnter,
  onCopyPasteAttempt,
}: UseEventLoggerOptions): UseEventLoggerResult {
  const isInterviewer = role === "interviewer";
  const isInterviewee = role === "interviewee";

  const [roomSummary, setRoomSummary] = useState<RoomIntegritySummary | null>(null);
  const [liveIntervieweeOutsideExtraSec, setLiveIntervieweeOutsideExtraSec] =
    useState(0);

  // Refs for accurate synchronous access inside interviewee DOM listeners
  const isAwayRef = useRef(false);
  const lastAltTabAtRef = useRef(0);
  const lastClipboardRef = useRef<{ action: string; source: string; at: number }>({
    action: "",
    source: "",
    at: 0,
  });
  const lastNativePasteAtRef = useRef(0);
  const wasFullscreenRef = useRef(false);
  const outsideStartMsRef = useRef<number | null>(null);
  const altHeldRef = useRef(false);
  const metaHeldRef = useRef(false);
  const nativeWriteTextRef = useRef<((text: string) => Promise<void>) | null>(null);

  const callbacksRef = useRef({
    getEditorSelectionText,
    onAltTab,
    onFullscreenExit,
    onFullscreenEnter,
    onCopyPasteAttempt,
  });
  callbacksRef.current = {
    getEditorSelectionText,
    onAltTab,
    onFullscreenExit,
    onFullscreenEnter,
    onCopyPasteAttempt,
  };

  const applyServerUpdate = useCallback(
    (summary: RoomIntegritySummary) => {
      if (!isInterviewer) return;
      setRoomSummary(summary);
      const openStart = getOpenExitStartTimestamp(summary.events);
      setLiveIntervieweeOutsideExtraSec(
        openStart !== null ? Math.floor(Math.max(0, Date.now() - openStart) / 1000) : 0,
      );
    },
    [isInterviewer],
  );

  const refreshSummary = useCallback(async () => {
    if (!isInterviewer || !roomId || !token) return null;
    try {
      const res = await fetch(
        `/api/rooms/${encodeURIComponent(roomId)}/integrity`,
        {
          headers: { Authorization: `Bearer ${token}` },
          cache: "no-store",
        },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        ok?: boolean;
        summary?: RoomIntegritySummary;
      };
      if (data.ok && data.summary) {
        applyServerUpdate(data.summary);
        return data.summary;
      }
    } catch {
      // Ignore transient fetch errors
    }
    return null;
  }, [applyServerUpdate, isInterviewer, roomId, token]);

  const sendIntegrityEvent = useCallback(
    async (payload: IntegrityEventPayload, useKeepalive = false) => {
      if (!isInterviewee) return;

      const enrichedPayload: IntegrityEventPayload = {
        ...payload,
        timestamp: payload.timestamp ?? Date.now(),
      };

      const socket = socketRef.current;
      if (!useKeepalive && socket?.connected) {
        socket.emit("integrity:event", enrichedPayload);
        return;
      }

      if (!token || !roomId) return;
      try {
        await fetch(`/api/rooms/${encodeURIComponent(roomId)}/integrity`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(enrichedPayload),
          keepalive: useKeepalive,
        });
      } catch {
        // Ignore network errors during unload
      }
    },
    [isInterviewee, roomId, socketRef, token],
  );

  const flushPendingDuration = useCallback(
    async (useKeepalive = false) => {
      if (!isInterviewee || outsideStartMsRef.current === null) return;
      const durationMs = Math.max(0, Date.now() - outsideStartMsRef.current);
      outsideStartMsRef.current = null;
      if (durationMs <= 0) return;

      await sendIntegrityEvent(
        {
          eventType: "fullscreen_exit_duration",
          metadata: { durationMs },
        },
        useKeepalive,
      );
    },
    [isInterviewee, sendIntegrityEvent],
  );

  const copyWithNativeClipboard = useCallback(async (text: string) => {
    try {
      const currentClipboard = navigator.clipboard as
        | (Clipboard & { __locked?: boolean })
        | undefined;
      const writeFn =
        nativeWriteTextRef.current ||
        (currentClipboard &&
        !currentClipboard.__locked &&
        typeof currentClipboard.writeText === "function"
          ? currentClipboard.writeText.bind(currentClipboard)
          : null);
      if (!writeFn) return false;
      await writeFn(text);
      return true;
    } catch {
      return false;
    }
  }, []);

  const reportClipboardAttempt = useCallback(
    (
      action: "copy" | "cut" | "paste",
      rawText: string,
      source: "clipboard_event" | "shortcut" | "monaco" = "monaco",
    ) => {
      if (!isInterviewee) return;
      const now = Date.now();
      const prev = lastClipboardRef.current;
      // Only deduplicate duplicate layers firing for the same physical action (different source within 40ms),
      // never drop repeated user attempts from the same source.
      if (
        prev.action === action &&
        prev.source !== source &&
        now - prev.at < 40
      ) {
        return;
      }
      lastClipboardRef.current = { action, source, at: now };

      const textLength = rawText.length;
      const truncated = textLength > MAX_CAPTURED_TEXT_LEN;
      const text = truncated
        ? rawText.slice(0, MAX_CAPTURED_TEXT_LEN)
        : rawText;

      callbacksRef.current.onCopyPasteAttempt?.(action);

      void sendIntegrityEvent({
        eventType: "copy_paste",
        metadata: {
          action,
          source,
          text,
          textLength,
          truncated,
        },
        timestamp: now,
      });
    },
    [isInterviewee, sendIntegrityEvent],
  );

  // Only the interviewer hydrates and polls/views persisted interviewee logs
  useEffect(() => {
    if (!isInterviewer || !roomId || !token) return;
    void refreshSummary();
  }, [isInterviewer, refreshSummary, roomId, token]);

  // Live ticker on interviewer side when interviewee is currently outside fullscreen
  const openIntervieweeExitStart = useMemo(
    () =>
      isInterviewer && roomSummary
        ? getOpenExitStartTimestamp(roomSummary.events)
        : null,
    [isInterviewer, roomSummary],
  );

  useEffect(() => {
    if (!isInterviewer || openIntervieweeExitStart === null) {
      setLiveIntervieweeOutsideExtraSec(0);
      return;
    }

    const update = () => {
      setLiveIntervieweeOutsideExtraSec(
        Math.floor(Math.max(0, Date.now() - openIntervieweeExitStart) / 1000),
      );
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [isInterviewer, openIntervieweeExitStart]);

  // Attach DOM + Window + Clipboard logging/guard listeners ONLY for the interviewee
  useEffect(() => {
    if (!enabled || !isInterviewee) return;

    const currentlyFullscreen = Boolean(getFullscreenElement());
    wasFullscreenRef.current = currentlyFullscreen;
    outsideStartMsRef.current = currentlyFullscreen ? null : Date.now();

    // Neutralize navigator.clipboard while interviewee monitoring is active
    try {
      const existingClipboard = navigator.clipboard as
        | (Clipboard & { __locked?: boolean })
        | undefined;
      if (
        existingClipboard &&
        !existingClipboard.__locked &&
        typeof existingClipboard.writeText === "function"
      ) {
        nativeWriteTextRef.current =
          existingClipboard.writeText.bind(existingClipboard);
      }

      const rejectClipboard = () =>
        Promise.reject(
          new DOMException(
            "Clipboard access is strictly prohibited in this session.",
            "NotAllowedError",
          ),
        );
      Object.defineProperty(navigator, "clipboard", {
        value: {
          __locked: true,
          read: rejectClipboard,
          readText: rejectClipboard,
          write: rejectClipboard,
          writeText: rejectClipboard,
        },
        configurable: true,
        writable: false,
      });
    } catch {
      // Browser may seal navigator.clipboard in some contexts
    }

    let blurTimer: ReturnType<typeof setTimeout> | null = null;
    const pasteFallbackTimers = new Set<number>();

    const recordAltTab = (reason: "visibilitychange" | "blur" | "shortcut") => {
      if (isSuspendedRef?.current) return;
      if (reason !== "shortcut" && isAwayRef.current) return;

      const now = Date.now();
      if (now - lastAltTabAtRef.current < 400) return;

      lastAltTabAtRef.current = now;
      if (reason !== "shortcut") {
        isAwayRef.current = true;
      }

      callbacksRef.current.onAltTab?.();

      void sendIntegrityEvent({
        eventType: "alt_tab",
        metadata: { reason },
        timestamp: now,
      });
    };

    const markReturned = () => {
      if (!document.hidden && document.hasFocus()) {
        isAwayRef.current = false;
      }
    };

    const handleVisibilityChange = () => {
      if (document.hidden) {
        recordAltTab("visibilitychange");
      } else {
        markReturned();
      }
    };

    const handleWindowBlur = () => {
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!document.hasFocus() || document.hidden) {
          recordAltTab("blur");
        }
      }, 80);
    };

    const handleWindowFocus = () => {
      if (blurTimer) {
        clearTimeout(blurTimer);
        blurTimer = null;
      }
      markReturned();
    };

    const handleFullscreenChange = () => {
      const inFs = Boolean(getFullscreenElement());
      const now = Date.now();

      if (wasFullscreenRef.current && !inFs) {
        wasFullscreenRef.current = false;
        outsideStartMsRef.current = now;
        callbacksRef.current.onFullscreenExit?.();

        void sendIntegrityEvent({
          eventType: "fullscreen_exit",
          timestamp: now,
        });
      } else if (!wasFullscreenRef.current && inFs) {
        wasFullscreenRef.current = true;

        if (outsideStartMsRef.current !== null) {
          const durationMs = Math.max(0, now - outsideStartMsRef.current);
          outsideStartMsRef.current = null;
          if (durationMs > 0) {
            void sendIntegrityEvent({
              eventType: "fullscreen_exit_duration",
              metadata: { durationMs },
              timestamp: now,
            });
          }
        }

        callbacksRef.current.onFullscreenEnter?.();
        void sendIntegrityEvent({
          eventType: "fullscreen_enter",
          timestamp: now,
        });
      }
    };

    const getAnySelectedText = () => {
      const domText = getSelectedDomText();
      if (domText) return domText;
      return callbacksRef.current.getEditorSelectionText?.() ?? "";
    };

    const handleBlockedClipboard = (event: Event) => {
      const clipboardEvent = event as ClipboardEvent;
      let capturedText = "";
      if (event.type === "paste") {
        lastNativePasteAtRef.current = Date.now();
        for (const timerId of pasteFallbackTimers) {
          window.clearTimeout(timerId);
        }
        pasteFallbackTimers.clear();
        capturedText =
          clipboardEvent.clipboardData?.getData("text/plain") ||
          clipboardEvent.clipboardData?.getData("text") ||
          "";
      } else if (event.type === "copy" || event.type === "cut") {
        capturedText = getAnySelectedText();
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      if (
        event.type === "copy" ||
        event.type === "cut" ||
        event.type === "paste"
      ) {
        reportClipboardAttempt(event.type, capturedText, "clipboard_event");
      }
    };

    const handleBeforeInput = (event: InputEvent) => {
      if (
        event.inputType === "insertFromPaste" ||
        event.inputType === "insertFromPasteAsQuotation"
      ) {
        const text =
          event.dataTransfer?.getData("text/plain") ||
          event.dataTransfer?.getData("text") ||
          event.data ||
          "";
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const now = Date.now();
        if (now - lastNativePasteAtRef.current >= 40) {
          lastNativePasteAtRef.current = now;
          reportClipboardAttempt("paste", text, "clipboard_event");
        }
      } else if (event.inputType === "deleteByCut") {
        const selected = getAnySelectedText();
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        reportClipboardAttempt("cut", selected, "clipboard_event");
      }
    };

    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.code === "AltLeft" ||
        event.code === "AltRight" ||
        event.key === "Alt"
      ) {
        altHeldRef.current = true;
      }
      if (
        event.code === "MetaLeft" ||
        event.code === "MetaRight" ||
        event.key === "Meta"
      ) {
        metaHeldRef.current = true;
      }

      if (
        isTabSwitchShortcut(event, {
          altHeld: altHeldRef.current,
          metaHeld: metaHeldRef.current,
        })
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!event.repeat) {
          recordAltTab("shortcut");
        }
        return;
      }

      const isCtrlOrMeta = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      const code = event.code;

      const isCopyShortcut =
        isCtrlOrMeta &&
        (key === "c" || code === "KeyC" || key === "insert" || code === "Insert");
      const isCutShortcut =
        (isCtrlOrMeta && (key === "x" || code === "KeyX")) ||
        (event.shiftKey && (key === "delete" || code === "Delete"));
      const isPasteShortcut =
        (isCtrlOrMeta && (key === "v" || code === "KeyV")) ||
        (event.shiftKey && (key === "insert" || code === "Insert"));

      if (isCopyShortcut || isCutShortcut) {
        const action = isCutShortcut ? "cut" : "copy";
        const selected = getAnySelectedText();
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!event.repeat) {
          reportClipboardAttempt(action, selected, "shortcut");
        }
        return;
      }

      // For paste shortcuts, allow the browser to fire the native "paste" ClipboardEvent so
      // clipboardData.getData("text/plain") can be captured before handleBlockedClipboard cancels it.
      // Fall back to a shortcut log if focus is on a non-editable element that skips "paste".
      if (isPasteShortcut && !event.repeat) {
        const shortcutAt = Date.now();
        const timerId = window.setTimeout(() => {
          pasteFallbackTimers.delete(timerId);
          if (lastNativePasteAtRef.current < shortcutAt) {
            reportClipboardAttempt("paste", "", "shortcut");
          }
        }, 60);
        pasteFallbackTimers.add(timerId);
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (
        isTabSwitchShortcut(event, {
          altHeld: altHeldRef.current,
          metaHeld: metaHeldRef.current,
        })
      ) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }

      if (
        event.code === "AltLeft" ||
        event.code === "AltRight" ||
        event.key === "Alt"
      ) {
        altHeldRef.current = false;
      }
      if (
        event.code === "MetaLeft" ||
        event.code === "MetaRight" ||
        event.key === "Meta"
      ) {
        metaHeldRef.current = false;
      }
    };

    const handlePageHide = () => {
      void flushPendingDuration(true);
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("copy", handleBlockedClipboard, true);
    window.addEventListener("cut", handleBlockedClipboard, true);
    window.addEventListener("paste", handleBlockedClipboard, true);
    window.addEventListener("beforeinput", handleBeforeInput, true);
    window.addEventListener("contextmenu", handleContextMenu, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("pagehide", handlePageHide);

    return () => {
      if (blurTimer) clearTimeout(blurTimer);
      for (const timerId of pasteFallbackTimers) {
        window.clearTimeout(timerId);
      }
      pasteFallbackTimers.clear();
      altHeldRef.current = false;
      metaHeldRef.current = false;
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
      document.removeEventListener(
        "webkitfullscreenchange",
        handleFullscreenChange,
      );
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      window.removeEventListener("blur", handleWindowBlur);
      window.removeEventListener("focus", handleWindowFocus);
      window.removeEventListener("copy", handleBlockedClipboard, true);
      window.removeEventListener("cut", handleBlockedClipboard, true);
      window.removeEventListener("paste", handleBlockedClipboard, true);
      window.removeEventListener("beforeinput", handleBeforeInput, true);
      window.removeEventListener("contextmenu", handleContextMenu, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("pagehide", handlePageHide);
    };
  }, [
    enabled,
    flushPendingDuration,
    isInterviewee,
    isSuspendedRef,
    reportClipboardAttempt,
    sendIntegrityEvent,
  ]);

  const observedTotals = useMemo<IntegrityCounters>(() => {
    if (!isInterviewer || !roomSummary) {
      return createEmptyIntegrityCounters();
    }
    return {
      ...roomSummary.totals,
      fullscreenExitSeconds:
        roomSummary.totals.fullscreenExitSeconds + liveIntervieweeOutsideExtraSec,
    };
  }, [isInterviewer, liveIntervieweeOutsideExtraSec, roomSummary]);

  const recentEvents = useMemo(
    () =>
      isInterviewer && roomSummary ? roomSummary.events.slice(-25).reverse() : [],
    [isInterviewer, roomSummary],
  );

  return {
    observedTotals,
    roomSummary: isInterviewer ? roomSummary : null,
    recentEvents,
    isIntervieweeOutsideFullscreen:
      isInterviewer && openIntervieweeExitStart !== null,
    refreshSummary,
    flushPendingDuration,
    applyServerUpdate,
    copyWithNativeClipboard,
    reportClipboardAttempt,
  };
}
