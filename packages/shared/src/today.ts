import type { FocusState, TodayTask } from "./types.ts";

export const FOCUS_WORK_MS = 25 * 60_000;
export const FOCUS_BREAK_MS = 5 * 60_000;
export const TODAY_PAGE_ROWS = 10;

/** SP durations are milliseconds; a zero estimate means no estimate was set. */
export function taskEffortLabel(spent: unknown, estimate: unknown): string {
  function compact(ms: unknown): string {
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
    if (ms > 0 && ms < 60_000) return "<1m";
    const minutes = Math.floor(ms / 60_000);
    if (minutes < 60) return `${minutes}m`;
    const remainder = minutes % 60;
    return `${Math.floor(minutes / 60)}h${remainder ? `${remainder}m` : ""}`;
  }
  return `${compact(spent)}/${estimate === 0 ? "—" : compact(estimate)}`;
}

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

export function activeFocusReadout(focus: FocusState, now: number) {
  return focus.phase === "work" || focus.phase === "break" ? focusReadout(focus, now) : null;
}

export function focusReviewMinutes({ startedAt, endedAt }: NonNullable<FocusState["review"]>) {
  if (endedAt === null) return null;
  const elapsed = Math.max(0, endedAt - startedAt);
  return elapsed < 60_000 ? "<1" : String(Math.floor(elapsed / 60_000));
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
