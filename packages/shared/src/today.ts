import type { FocusState, TodayTask } from "./types.ts";

export const FOCUS_WORK_MS = 25 * 60_000;
export const FOCUS_BREAK_MS = 5 * 60_000;
export const TODAY_PAGE_ROWS = 10;

export function focusReadout(focus: FocusState, now: number) {
  const targetMs =
    focus.startedAt !== null && focus.endsAt !== null
      ? focus.endsAt - focus.startedAt
      : FOCUS_WORK_MS;
  const elapsed =
    focus.startedAt === null ? 0 : Math.floor(Math.max(0, now - focus.startedAt) / 60_000);
  const label = focus.phase === "work" ? "已专注" : focus.phase === "break" ? "已休息" : "番茄钟";
  const reached = focus.endsAt !== null && now >= focus.endsAt;
  const advice = !reached
    ? null
    : focus.phase === "work"
      ? "建议休息"
      : focus.phase === "break"
        ? "可以开始下一轮"
        : null;
  return { elapsed, target: Math.ceil(targetMs / 60_000), label, advice };
}

export function upcomingTask(rows: readonly TodayTask[], currentId: string | null, now: number) {
  let next: TodayTask | undefined;
  let nearest = 10 * 60_000;
  for (const row of rows) {
    if (row.id === currentId || row.scheduledAt === null) continue;
    const delta = row.scheduledAt - now;
    if (delta <= 0 || delta > nearest || (next && delta === nearest)) continue;
    nearest = delta;
    next = row;
  }
  return next
    ? { task: next, label: `${Math.ceil(nearest / 60_000)} 分钟后 · ${next.when} ${next.title}` }
    : null;
}
