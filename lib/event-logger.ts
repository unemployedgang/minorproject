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

export interface RoomClipboardTarget {
  readSelection: () => string;
  replaceSelection: (text: string) => boolean;
}

export interface UseEventLoggerOptions {
  enabled: boolean;
  role: ParticipantRole;
  roomId: string;
  token: string | null;
  socketRef: React.RefObject<Socket<ServerToClientEvents, ClientToServerEvents> | null>;
  isSuspendedRef?: React.RefObject<boolean>;
  getEditorClipboardTarget?: () => RoomClipboardTarget | null;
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
  copyRoomText: (text: string) => Promise<boolean>;
}

const MAX_CAPTURED_TEXT_LEN = 4000;
const ROOM_CLIPBOARD_PREFIX = "Interview Room clipboard: ";

function createRoomClipboardItem(text: string) {
  return { text, marker: ROOM_CLIPBOARD_PREFIX + crypto.randomUUID() };
}

function getStdinClipboardTarget(): RoomClipboardTarget | null {
  const input = document.activeElement;
  if (!(input instanceof HTMLTextAreaElement) || !input.classList.contains("io-stdin-textarea")) {
    return null;
  }
  return {
    readSelection: () => input.value.slice(input.selectionStart, input.selectionEnd),
    replaceSelection: (text) => {
      if (input.readOnly || input.disabled) return false;
      input.setRangeText(text, input.selectionStart, input.selectionEnd, "end");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    },
  };
}

function getSelectedWorkspaceText(): string {
  const selection = window.getSelection();
  const start = selection?.anchorNode?.parentElement?.closest(".workspace-grid");
  const end = selection?.focusNode?.parentElement?.closest(".workspace-grid");
  return start && start === end ? selection?.toString() ?? "" : "";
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
  getEditorClipboardTarget,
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
  const roomClipboardRef = useRef<ReturnType<typeof createRoomClipboardItem> | null>(null);
  const writeSystemClipboardRef = useRef<((text: string) => Promise<void>) | null>(null);

  const callbacksRef = useRef({
    getEditorClipboardTarget,
    onAltTab,
    onFullscreenExit,
    onFullscreenEnter,
    onCopyPasteAttempt,
  });
  callbacksRef.current = {
    getEditorClipboardTarget,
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

  const copyRoomText = useCallback(async (text: string) => {
    const item = enabled && isInterviewee ? createRoomClipboardItem(text) : null;
    try {
      if (item) {
        const write = writeSystemClipboardRef.current;
        if (!write) return false;
        roomClipboardRef.current = item;
        await write(item.marker);
      } else {
        await navigator.clipboard.writeText(text);
      }
      return true;
    } catch {
      if (item && roomClipboardRef.current === item) roomClipboardRef.current = null;
      return false;
    }
  }, [enabled, isInterviewee]);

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

    // Only the room clipboard is available while interviewee monitoring is active.
    const nativeClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    writeSystemClipboardRef.current = navigator.clipboard?.writeText.bind(navigator.clipboard) ?? null;
    let clipboardPatched = false;
    try {
      const rejectClipboard = () =>
        Promise.reject(
          new DOMException(
            "System clipboard access is unavailable inside this interview.",
            "NotAllowedError",
          ),
        );
      Object.defineProperty(navigator, "clipboard", {
        value: {
          read: rejectClipboard,
          readText: rejectClipboard,
          write: rejectClipboard,
          writeText: rejectClipboard,
        },
        configurable: true,
        writable: false,
      });
      clipboardPatched = true;
    } catch {
      // Browser may seal navigator.clipboard in some contexts
    }

    let blurTimer: ReturnType<typeof setTimeout> | null = null;
    const pasteFallbackTimers = new Set<number>();
    let pendingRoomMarker: string | null = null;
    let focusState: "focused" | "away" | "stopped" | undefined;

    const reportFocusState = (state: "focused" | "away" | "stopped", keepalive = false) => {
      if (focusState === state) return;
      focusState = state;
      void sendIntegrityEvent({ eventType: "focus_state", metadata: { state } }, keepalive);
    };

    const observeFocus = () => {
      reportFocusState(document.hidden || !document.hasFocus() ? "away" : "focused");
    };

    observeFocus();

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
      observeFocus();
      if (document.hidden) {
        recordAltTab("visibilitychange");
      } else {
        markReturned();
      }
    };

    const handleWindowBlur = () => {
      observeFocus();
      if (blurTimer) clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        if (!document.hasFocus() || document.hidden) {
          recordAltTab("blur");
        }
      }, 80);
    };

    const handleWindowFocus = () => {
      observeFocus();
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

    const getClipboardTarget = () =>
      getStdinClipboardTarget() ?? callbacksRef.current.getEditorClipboardTarget?.();

    const getRoomCopyText = (action: "copy" | "cut") => {
      const target = getClipboardTarget();
      const selected = target?.readSelection() ?? getSelectedWorkspaceText();
      if (!selected || (action === "cut" && !target?.replaceSelection(""))) return "";
      return selected;
    };

    const publishRoomCopy = (text: string) => {
      const item = createRoomClipboardItem(text);
      roomClipboardRef.current = item;
      pendingRoomMarker = item.marker;
      try {
        // Dispatch a copy event under the current shortcut's user activation.
        document.execCommand("copy");
      } finally {
        const markerWasWritten = pendingRoomMarker === null;
        pendingRoomMarker = null;
        if (!markerWasWritten) void copyRoomText(text);
      }
    };

    const handleRoomPaste = (systemText: string) => {
      const item = roomClipboardRef.current;
      if (item && systemText === item.marker) {
        getClipboardTarget()?.replaceSelection(item.text);
        return;
      }
      const outsideText = systemText.startsWith(ROOM_CLIPBOARD_PREFIX) ? "" : systemText;
      reportClipboardAttempt("paste", outsideText, "clipboard_event");
    };

    const handleClipboardEvent = (event: ClipboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const data = event.clipboardData;
      if (event.type === "paste") {
        lastNativePasteAtRef.current = Date.now();
        for (const timerId of pasteFallbackTimers) window.clearTimeout(timerId);
        pasteFallbackTimers.clear();
        handleRoomPaste(data?.getData("text/plain") || data?.getData("text") || "");
        return;
      }
      if (!data) return;

      if (event.type === "copy" && pendingRoomMarker !== null) {
        data.setData("text/plain", pendingRoomMarker);
        pendingRoomMarker = null;
        return;
      }

      if (event.type === "copy" || event.type === "cut") {
        const text = getRoomCopyText(event.type);
        if (!text) return;
        const item = createRoomClipboardItem(text);
        roomClipboardRef.current = item;
        data.setData("text/plain", item.marker);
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
          handleRoomPaste(text);
        }
      } else if (event.inputType === "deleteByCut") {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        const text = getRoomCopyText("cut");
        if (text) void copyRoomText(text);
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
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        if (!event.repeat) {
          const text = getRoomCopyText(action);
          if (text) publishRoomCopy(text);
        }
        return;
      }

      // Let the native paste event supply the clipboard contents before deciding its source.
      // A non-editable target may skip the paste event, so keep a shortcut fallback.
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
      roomClipboardRef.current = null;
      reportFocusState("stopped", true);
      void flushPendingDuration(true);
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    document.addEventListener("webkitfullscreenchange", handleFullscreenChange);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("blur", handleWindowBlur);
    window.addEventListener("focus", handleWindowFocus);
    window.addEventListener("copy", handleClipboardEvent, true);
    window.addEventListener("cut", handleClipboardEvent, true);
    window.addEventListener("paste", handleClipboardEvent, true);
    window.addEventListener("beforeinput", handleBeforeInput, true);
    window.addEventListener("contextmenu", handleContextMenu, true);
    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("pageshow", observeFocus);

    return () => {
      roomClipboardRef.current = null;
      writeSystemClipboardRef.current = null;
      if (clipboardPatched) {
        if (nativeClipboard) Object.defineProperty(navigator, "clipboard", nativeClipboard);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
      reportFocusState("stopped", true);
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
      window.removeEventListener("copy", handleClipboardEvent, true);
      window.removeEventListener("cut", handleClipboardEvent, true);
      window.removeEventListener("paste", handleClipboardEvent, true);
      window.removeEventListener("beforeinput", handleBeforeInput, true);
      window.removeEventListener("contextmenu", handleContextMenu, true);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("pageshow", observeFocus);
    };
  }, [
    copyRoomText,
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
    copyRoomText,
  };
}
