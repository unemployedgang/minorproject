"use client";

import { useDarkMode } from "@/components/ThemeSwitch";
import { registerEditorThemes } from "@/lib/editor-theme";
import Editor, { loader } from "@monaco-editor/react";
import ThemeSwitch from "@/components/ThemeSwitch";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { SUPPORTED_LANGUAGES } from "@/lib/languages";
import { getStoredRoomAuth } from "@/lib/room-auth-storage";
import { getSessionReportToken } from "@/lib/session-report";
import type { SessionReport } from "@/types/session-report";
import styles from "./report.module.css";

loader.config({ paths: { vs: "/monaco/vs" } });

type TimelineEvent = SessionReport["integrity"]["timeline"][number];
type ReportState = { report: SessionReport } | { error: string } | null;

const percentFormat = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });

function formatTime(timestamp: number) {
  return new Date(timestamp).toLocaleString();
}

function formatDuration(ms: number) {
  if (ms > 0 && ms < 1000) return ms + " ms";
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return [hours && hours + " h", minutes && minutes + " min", seconds % 60 + " s"]
    .filter(Boolean).join(" ");
}

function describeEvent(event: TimelineEvent) {
  switch (event.eventType) {
    case "alt_tab":
      if (event.reason === "shortcut") return "Alt+Tab shortcut";
      if (event.reason === "visibilitychange") return "Tab hidden";
      if (event.reason === "blur") return "Window lost focus";
      return "Alt+Tab or focus loss";
    case "focus_state":
      if (event.focusState === "away") return "Room lost focus";
      if (event.focusState === "stopped") return "Focus tracking stopped";
      return "Room in focus";
    case "fullscreen_exit":
      return "Exited fullscreen";
    case "fullscreen_enter":
      return "Entered fullscreen";
    case "fullscreen_exit_duration":
      return "Time outside fullscreen";
    case "copy_paste":
      if (event.action === "copy") return "Copy attempt";
      if (event.action === "cut") return "Cut attempt";
      if (event.action === "paste") return "Blocked paste attempt";
      return "Clipboard event";
  }
}

function TimelineRows({ event }: { event: TimelineEvent }) {
  const [expanded, setExpanded] = useState(false);
  const { followUp } = event;
  const detailsId = "timeline-actions-" + event.id;
  const timing = (timestamp: number | null, empty: string) => {
    if (timestamp === null || !followUp) return empty;
    return formatDuration(timestamp - followUp.windowStartedAt) + " after event (" + formatTime(timestamp) + ")";
  };

  return (
    <>
      <tr>
        <td>
          <div className={styles.timelineTime}>
            <time dateTime={new Date(event.createdAt).toISOString()}>{formatTime(event.createdAt)}</time>
            {followUp !== undefined && (
              <button type="button" className={styles.timelineToggle} aria-expanded={expanded}
                aria-controls={detailsId} onClick={() => setExpanded((wasExpanded) => !wasExpanded)}>
                {expanded ? "Hide actions" : "Show actions"}
              </button>
            )}
          </div>
        </td>
        <td>{event.participantName}</td>
        <td>{describeEvent(event)}</td>
        <td>{event.durationMs !== null ? formatDuration(event.durationMs) :
          event.characterCount !== null ? event.characterCount + " chars" : "—"}</td>
      </tr>
      {followUp !== undefined && (
        <tr id={detailsId} hidden={!expanded}>
          <td colSpan={4}>
            {followUp === null ? <p className={styles.muted}>Follow-up activity is unavailable for this event.</p> : (
              <div className={styles.followUp}>
                <p className={styles.muted}>
                  Activity in the {formatDuration(followUp.windowEndedAt - followUp.windowStartedAt)} after the event.
                </p>
                <dl className={styles.details}>
                  <div><dt>Editing resumed</dt><dd>{timing(followUp.firstEditAt, "No editor change recorded")}</dd></div>
                  <div><dt>Distinct line positions changed</dt><dd>{followUp.distinctLinesChanged}</dd></div>
                  <div><dt>Next code run</dt><dd>{timing(followUp.nextRunAt, "No code run recorded")}</dd></div>
                </dl>
              </div>
            )}
          </td>
        </tr>
      )}
    </>
  );
}

function downloadReport(report: SessionReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "interview-report-" + report.roomId + ".json";
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function SessionReportPage() {
  const { roomId } = useParams<{ roomId: string }>();
  return <SessionReportView key={roomId} roomId={roomId} />;
}

function SessionReportView({ roomId }: { roomId: string }) {
  const dark = useDarkMode();
  const [state, setState] = useState<ReportState>(null);

  useEffect(() => {
    const controller = new AbortController();
    async function loadReport() {
      const roomAuth = getStoredRoomAuth(roomId);
      const token = getSessionReportToken(roomId) ??
        (roomAuth?.role === "interviewer" ? roomAuth.token : null);
      if (!token) {
        setState({ error: "Open this report from the interviewer's original room tab." });
        return;
      }

      try {
        const response = await fetch("/api/rooms/" + encodeURIComponent(roomId) + "/report", {
          headers: { Authorization: "Bearer " + token },
          cache: "no-store",
          signal: controller.signal,
        });
        const body = await response.json();
        if (controller.signal.aborted) return;
        setState(response.ok ? { report: body as SessionReport } : { error: body.error ?? "Could not load the report." });
      } catch {
        if (!controller.signal.aborted) setState({ error: "Could not load the report. Try reloading this page." });
      }
    }

    void loadReport();
    return () => controller.abort();
  }, [roomId]);

  const report = state && "report" in state ? state.report : null;
  const language = SUPPORTED_LANGUAGES.find((entry) => entry.id === report?.language);

  return (
    <main className={styles.report}>
      <div className="report-navigation"><Link className={styles.back} href={"/room/" + encodeURIComponent(roomId)}>← Back to room</Link><ThemeSwitch /></div>
      <header className={styles.header}>
        <div>
          <h1>Session report</h1>
          {report && <p className={styles.muted}>Available until {formatTime(report.availableUntil)}</p>}
        </div>
        {report && (
          <div className={styles.actions}>
            <button type="button" onClick={() => downloadReport(report)}>Export JSON</button>
            <button type="button" onClick={() => window.print()}>Print / save PDF</button>
          </div>
        )}
      </header>

      {!state && <p role="status">Loading session report…</p>}
      {state && "error" in state && <p role="alert">{state.error}</p>}
      {report && (
        <>
          <section className={styles.panel} aria-labelledby="session-details">
            <h2 id="session-details">Session details</h2>
            <dl className={styles.details}>
              <div><dt>Room ID</dt><dd>{report.roomId}</dd></div>
              <div><dt>Status</dt><dd>{report.status === "expired" ? "Expired" : "Ended"}</dd></div>
              <div><dt>Started</dt><dd>{formatTime(report.startedAt)}</dd></div>
              <div><dt>Ended</dt><dd>{formatTime(report.endedAt)}</dd></div>
              <div><dt>Duration</dt><dd>{formatDuration(report.durationMs)}</dd></div>
              <div><dt>Language</dt><dd>{language?.label ?? report.language}</dd></div>
              <div><dt>Participants</dt><dd>
                {report.participants.map(({ id, name, role }) =>
                  <span className={styles.participant} key={id ?? name}>{name}{role && " (" + role + ")"}</span>,
                )}
              </dd></div>
            </dl>
          </section>

          <section className={styles.panel} aria-labelledby="integrity-summary">
            <h2 id="integrity-summary">Integrity summary</h2>
            <dl className={styles.metrics}>
              <div><dt>Tab and window focus losses</dt><dd>{report.integrity.tabWindowSwitches}</dd></div>
              <div><dt>Alt+Tab shortcut attempts</dt><dd>{report.integrity.altTabAttempts}</dd></div>
              <div>
                <dt>Tracked time out of focus</dt>
                <dd>{report.integrity.unfocusedPercent === null ? "Unavailable" : percentFormat.format(report.integrity.unfocusedPercent / 100)}</dd>
              </div>
              <div><dt>Total time out of focus</dt><dd>{report.integrity.totalUnfocusedMs === null ? "Unavailable" : formatDuration(report.integrity.totalUnfocusedMs)}</dd></div>
              <div><dt>Longest time out of focus</dt><dd>{report.integrity.longestUnfocusedMs === null ? "Unavailable" : formatDuration(report.integrity.longestUnfocusedMs)}</dd></div>
              <div><dt>Total time outside fullscreen</dt><dd>{formatDuration(report.integrity.totalOutsideFullscreenMs)}</dd></div>
              <div><dt>Longest time outside fullscreen</dt><dd>{formatDuration(report.integrity.longestOutsideFullscreenMs)}</dd></div>
              <div><dt>Large paste attempts</dt><dd>{report.integrity.largePasteCount}</dd></div>
              <div><dt>Largest recorded paste</dt><dd>{report.integrity.largestPasteChars === null ? "—" : report.integrity.largestPasteChars + " chars"}</dd></div>
            </dl>
            <p className={styles.muted}>
              {report.integrity.focusTrackedMs !== null && <>Focus tracking covered {formatDuration(report.integrity.focusTrackedMs)}. </>}
              Review these activity signals in context before drawing conclusions about outside help. A paste is counted as large at 80 characters or four lines.
            </p>
          </section>

          <section className={styles.panel} aria-labelledby="execution-summary">
            <h2 id="execution-summary">Code execution</h2>
            <dl className={styles.metrics}>
              <div><dt>Total runs</dt><dd>{report.execution.runCount}</dd></div>
              {report.execution.statuses.map(({ status, count }) => <div key={status}><dt>{status}</dt><dd>{count}</dd></div>)}
            </dl>
          </section>

          <section className={styles.panel} aria-labelledby="integrity-timeline">
            <h2 id="integrity-timeline">Integrity timeline</h2>
            {report.integrity.timeline.length === 0 ? <p className={styles.muted}>No integrity events were recorded.</p> : (
              <div className={styles.tableWrap}>
                <table>
                  <thead><tr><th scope="col">Time</th><th scope="col">Participant</th><th scope="col">Event</th><th scope="col">Details</th></tr></thead>
                  <tbody>
                    {report.integrity.timeline.map((event) => <TimelineRows key={event.id} event={event} />)}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <section className={styles.panel} aria-labelledby="code-snapshot">
            <h2 id="code-snapshot">Final code snapshot</h2>
            {report.codeSnapshot === "" ? <p className={styles.muted}>The saved snapshot is empty.</p> : (
              <>
                <div className={styles.editor}>
                  <Editor
                    height={Math.min(560, Math.max(160, report.codeSnapshot.split("\n").length * 20 + 24))}
                    language={language?.monacoLanguage ?? "plaintext"}
                    value={report.codeSnapshot}
                    theme={dark ? "room-dark" : "room-light"}
                    beforeMount={registerEditorThemes}
                    options={{ fontFamily: '"IBM Plex Mono", Consolas, monospace', readOnly: true, domReadOnly: true, minimap: { enabled: false }, scrollBeyondLastLine: false, wordWrap: "on", ariaLabel: "Final code snapshot" }}
                    loading={<pre className={styles.code}>{report.codeSnapshot}</pre>}
                  />
                </div>
                <pre className={styles.printCode}>{report.codeSnapshot}</pre>
              </>
            )}
          </section>
        </>
      )}
    </main>
  );
}
