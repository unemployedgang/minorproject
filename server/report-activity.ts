import { getReportActivity, REVIEW_FOLLOW_UP_MS } from "@/server/db";
import type { IntegrityEventRecord } from "@/types/integrity";
import type { ReportFollowUp } from "@/types/session-report";

type LineRange = [start: number, end: number];
type Action = { id: number; timestamp: number; ranges: LineRange[] | null };

function countDistinctLines(ranges: LineRange[]) {
  ranges.sort(([a], [b]) => a - b);
  let lastEnd = 0;
  let count = 0;
  for (const [start, end] of ranges) {
    count += Math.max(0, end - Math.max(lastEnd, start - 1));
    lastEnd = Math.max(lastEnd, end);
  }
  return count;
}

function firstActionIndex(actions: Action[], start: number) {
  let low = 0;
  let high = actions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (actions[middle].timestamp < start) low = middle + 1;
    else high = middle;
  }
  return low;
}

export async function createReportFollowUpReader(roomId: string, endedAt: number) {
  const windows = new Map<number, { id: number; timestamp: number }>();
  const participants = new Map<string, Action[]>();
  for (const entry of await getReportActivity(roomId)) {
    if (entry.kind === "window") {
      if (entry.eventId !== null) windows.set(entry.eventId, { id: entry.id, timestamp: entry.timestamp });
      continue;
    }
    let actions = participants.get(entry.participantId);
    if (!actions) {
      actions = [];
      participants.set(entry.participantId, actions);
    }
    actions.push({
      id: entry.id,
      timestamp: entry.timestamp,
      ranges: entry.lineRanges === null ? null : JSON.parse(entry.lineRanges) as LineRange[],
    });
  }

  return (event: IntegrityEventRecord): ReportFollowUp | null | undefined => {
    const relevant = event.eventType === "alt_tab" ||
      (event.eventType === "focus_state" && event.metadata.state === "away") ||
      (event.eventType === "copy_paste" && event.metadata.action === "paste");
    if (!relevant) return undefined;
    const window = windows.get(event.id);
    if (!window || window.timestamp > endedAt) return null;
    const start = window.timestamp;

    const until = Math.min(start + REVIEW_FOLLOW_UP_MS, endedAt);
    const actions = participants.get(event.participantId) ?? [];
    const ranges: LineRange[] = [];
    let firstEditAt: number | null = null;
    let nextRunAt: number | null = null;
    for (let i = firstActionIndex(actions, start); i < actions.length; i++) {
      const action = actions[i];
      if (action.timestamp > until) break;
      if (action.timestamp === start && action.id < window.id) continue;
      if (action.ranges === null) {
        nextRunAt ??= action.timestamp;
      } else {
        firstEditAt ??= action.timestamp;
        for (const range of action.ranges) ranges.push(range);
      }
    }

    return {
      windowStartedAt: start,
      windowEndedAt: until,
      firstEditAt,
      distinctLinesChanged: countDistinctLines(ranges),
      nextRunAt,
    };
  };
}
