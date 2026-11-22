import type { TodayEstimate, TodayStats } from "@mira-panel/shared";

export interface Workday {
  key: string;
  start: number;
  end: number;
}

/** SP subtracts its configured minutes after midnight before reading the local date. */
export function spWorkday(now: number, startTime: string | null): Workday {
  const time = /^(\d{2}):(\d{2})$/.exec(startTime ?? "00:00");
  if (!time || Number(time[1]) > 23 || Number(time[2]) > 59) {
    throw new Error("SP 换日时间无效");
  }
  const offset = (Number(time[1]) * 60 + Number(time[2])) * 60_000;
  const start = new Date(now - offset);
  const year = start.getFullYear();
  const month = String(start.getMonth() + 1).padStart(2, "0");
  const day = String(start.getDate()).padStart(2, "0");
  const end = new Date(start);
  start.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 1);
  end.setHours(0, 0, 0, 0);
  return { key: `${year}-${month}-${day}`, start: +start + offset, end: +end + offset };
}

type Entry = Record<string, unknown>;

function asRecord(value: unknown): Entry | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Entry) : null;
}

const duration = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export function estimateRemaining(
  tasks: ReadonlyMap<string, Entry>,
  ids: readonly string[],
): TodayEstimate {
  const visited = new Set<string>();
  let remainingMs = 0;
  let unestimated = 0;
  function visit(id: string): void {
    if (visited.has(id)) return;
    visited.add(id);
    const task = tasks.get(id);
    if (task?.isDone === true) return;
    if (Array.isArray(task?.subTaskIds) && task.subTaskIds.length > 0) {
      for (const child of task.subTaskIds) {
        if (typeof child !== "string") {
          unestimated++;
          continue;
        }
        const parent = tasks.get(child)?.parentId;
        if (typeof parent === "string" && parent !== id) unestimated++;
        else visit(child);
      }
    } else if (duration(task?.timeEstimate) && task.timeEstimate > 0 && duration(task.timeSpent)) {
      remainingMs += Math.max(0, task.timeEstimate - task.timeSpent);
    } else {
      unestimated++;
    }
  }
  for (const id of ids) visit(id);
  return { remainingMs, unestimated };
}

export function aggregateTodayStats(input: unknown, day: Workday): TodayStats {
  if (!Array.isArray(input)) throw new Error("SP 返回了无法识别的任务历史");
  // SP returns active records before archives. Prefer the active copy if both exist.
  const tasks = new Map<string, Entry>();
  for (const item of input) {
    const task = asRecord(item);
    if (!task || typeof task.id !== "string" || !task.id) {
      throw new Error("SP 返回了无法识别的任务历史");
    }
    if (!tasks.has(task.id)) tasks.set(task.id, task);
  }

  let completed = 0;
  let loggedMs: number | null = 0;
  for (const task of tasks.values()) {
    if (
      task.isDone === true &&
      duration(task.doneOn) &&
      task.doneOn >= day.start &&
      task.doneOn < day.end &&
      task.wontDoOn !== task.doneOn
    ) {
      completed++;
    }
    if (loggedMs === null || (Array.isArray(task.subTaskIds) && task.subTaskIds.length > 0))
      continue;
    const ledger = asRecord(task.timeSpentOnDay);
    if (ledger && Object.hasOwn(ledger, day.key)) {
      const value = ledger[day.key];
      loggedMs =
        duration(value) && Number.isSafeInteger(loggedMs + value) ? loggedMs + value : null;
    } else if (
      !ledger &&
      (task.timeSpentOnDay != null || (duration(task.timeSpent) && task.timeSpent > 0))
    ) {
      loggedMs = null;
    }
  }
  return {
    validUntil: day.end,
    completed,
    loggedMs,
  };
}
