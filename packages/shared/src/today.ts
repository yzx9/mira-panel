import { fmtInt } from "./format.ts";
import type { CurrentTask, FocusState, TodayState, TodayStatsState, TodayTask } from "./types.ts";

export const FOCUS_WORK_MS = 25 * 60_000;
export const FOCUS_BREAK_MS = 5 * 60_000;
export const TODAY_PAGE_ROWS = 8;
export const COMPLETION_GRACE_MS = 15_000;

function compactDuration(ms: unknown): string {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "—";
  if (ms > 0 && ms < 60_000) return "<1m";
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const remainder = minutes % 60;
  return `${Math.floor(minutes / 60)}h${remainder ? `${remainder}m` : ""}`;
}

/** SP durations are milliseconds; a zero estimate means no estimate was set. */
export function taskEffortLabel(spent: unknown, estimate: unknown): string {
  return `${compactDuration(spent)}/${estimate === 0 ? "—" : compactDuration(estimate)}`;
}

export function taskListTitle({ title, projectName }: TodayTask): string {
  return projectName && projectName.toLowerCase() !== "inbox" ? `+${projectName} ${title}` : title;
}

export function todaySummaryReadout(
  today: TodayState,
  history: TodayStatsState | null,
  now: number,
) {
  const plan = today.plan && now < today.plan.validUntil ? today.plan : null;
  const stats = history?.stats && now < history.stats.validUntil ? history.stats : null;
  const estimate = plan?.estimate;
  const unestimated = estimate?.unestimated ?? 0;
  return [
    {
      id: "remaining",
      label: "剩余",
      value: plan && today.count != null ? fmtInt(today.count) : "—",
      detail: plan ? `/ ${fmtInt(plan.scheduled)} 项` : "",
      stale: !!plan && today.stale,
    },
    {
      id: "logged",
      label: "已记",
      value: compactDuration(stats?.loggedMs),
      detail: "",
      stale: stats?.loggedMs != null && !!history?.stale,
    },
    {
      id: "estimate",
      label: "预计剩余",
      value:
        !estimate || (estimate.remainingMs === 0 && unestimated > 0)
          ? "—"
          : compactDuration(estimate.remainingMs),
      detail: unestimated ? `${fmtInt(unestimated)} 项未估时` : "",
      stale: !!plan && today.stale,
    },
  ] as const;
}

export function focusReadout(focus: FocusState, now: number) {
  const targetMs =
    focus.startedAt !== null && focus.endsAt !== null
      ? focus.endsAt - focus.startedAt
      : FOCUS_WORK_MS;
  const elapsed =
    focus.startedAt === null
      ? 0
      : Math.floor(Math.max(0, (focus.waitingSince ?? now) - focus.startedAt) / 60_000);
  const label = focus.phase === "work" ? "已专注" : focus.phase === "break" ? "已休息" : "番茄钟";
  const reached = focus.waitingSince === undefined && focus.endsAt !== null && now >= focus.endsAt;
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

// A child's most recent start lifts its whole visible branch. Equal ranks keep SP order.
function byRecentStart(main: TodayTask[], recent: readonly string[]): TodayTask[] {
  if (!recent.length) return main;
  type Branch = { row: TodayTask; rank: number; children: Branch[]; parent?: Branch };
  const roots: Branch[] = [];
  const branches = new Map<string, Branch>();
  for (const row of main) {
    const parent = row.depth > 0 && row.parentId ? branches.get(row.parentId) : undefined;
    const branch: Branch = { row, rank: recent.length, children: [], parent };
    (parent?.children ?? roots).push(branch);
    branches.set(row.id, branch);
  }
  for (const [rank, id] of recent.entries()) {
    let branch = branches.get(id);
    while (branch && rank < branch.rank) {
      branch.rank = rank;
      branch = branch.parent;
    }
  }
  const sorted: TodayTask[] = [];
  function append(siblings: Branch[]) {
    for (const branch of siblings.sort((a, b) => a.rank - b.rank)) {
      sorted.push(branch.row);
      append(branch.children);
    }
  }
  append(roots);
  return sorted;
}

export function todayLists(
  rows: readonly TodayTask[],
  current: CurrentTask | null,
  now: number,
  recent: readonly string[] = [],
) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const byParent = new Map<string, TodayTask[]>();
  for (const row of rows) {
    if (!row.parentId) continue;
    const children = byParent.get(row.parentId);
    if (children) children.push(row);
    else byParent.set(row.parentId, [row]);
  }

  const trackedParentId =
    current &&
    (current.parentId ??
      byId.get(current.id)?.parentId ??
      rows.find((row) => row.childIds?.includes(current.id))?.id);
  const keepsMain = (row: TodayTask) =>
    !!current && (row.id === current.id || row.id === trackedParentId);
  const isScheduled = (row: TodayTask) => row.scheduledAt !== null && row.scheduledAt >= now;
  const mainIds = new Set<string>();
  // Projected nested rows follow their parent in the manually ordered array. A
  // future child stays nested under a visible main parent, even if also in Later.
  const main = rows.filter((row) => {
    const parent = row.depth > 0 && row.parentId ? byId.get(row.parentId) : undefined;
    if (!keepsMain(row) && (parent ? !mainIds.has(parent.id) : isScheduled(row))) return false;
    mainIds.add(row.id);
    return true;
  });

  const eligible = (row: TodayTask) => !keepsMain(row) && (!current || row.parentId !== current.id);
  const scheduled = rows.filter((row) => eligible(row) && isScheduled(row));
  const carriedIds = new Set(scheduled.map((row) => row.parentId));
  const scheduledRoots = scheduled.filter((row) => !row.parentId);
  const carriedRoots = rows.filter(
    (row) => !row.parentId && carriedIds.has(row.id) && eligible(row) && !isScheduled(row),
  );
  const laterRootIds = new Set([...scheduledRoots, ...carriedRoots].map((row) => row.id));
  const orphans = scheduled.filter((row) => row.parentId && !laterRootIds.has(row.parentId));

  // SP combines these buckets before the stable time sort. Only real Today
  // children can carry a parent into Later, but any direct child's time can sort it.
  const ordered = [scheduledRoots, carriedRoots, orphans]
    .flatMap((bucket, index) =>
      bucket.map((row) => ({
        row,
        index,
        time: (byParent.get(row.id) ?? []).reduce(
          (time, child) => Math.min(time, child.scheduledAt ?? Infinity),
          Math.min(row.scheduledAt ?? Infinity, row.outsideChildTime ?? Infinity),
        ),
      })),
    )
    .sort(
      (a, b) =>
        a.time - b.time ||
        a.index - b.index ||
        (a.row.sourceRank ?? Infinity) - (b.row.sourceRank ?? Infinity),
    );

  const later: TodayTask[] = [];
  const seen = new Set<string>();
  function append(row: TodayTask, depth: number) {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    later.push(row.depth === depth ? row : { ...row, depth });
  }
  for (const { row } of ordered) {
    append(row, 0);
    // Follow the parent's childIds when present, then recover broken/missing
    // child links from the projected rows rather than lose a Today member.
    for (const id of row.childIds ?? []) {
      const child = byId.get(id);
      if (child?.parentId === row.id) append(child, 1);
    }
    for (const child of byParent.get(row.id) ?? []) append(child, 1);
  }
  return { main: byRecentStart(main, recent), later };
}

const REMINDER_WINDOW_MS = 10 * 60_000;

export function taskReminder(rows: readonly TodayTask[], currentId: string | null, now: number) {
  let next: TodayTask | undefined;
  let scheduledAt = Infinity;
  let count = 0;
  for (const row of rows) {
    const at = row.scheduledAt;
    if (row.id === currentId || at === null || row.reminderSuppressed === "started") continue;
    if (at > now && (row.reminderSuppressed === "until-due" || at - now > REMINDER_WINDOW_MS))
      continue;
    count++;
    if (at >= scheduledAt) continue;
    scheduledAt = at;
    next = row;
  }
  if (!next) return null;
  const due = scheduledAt <= now;
  const taskLabel = `${next.when} ${next.title}`;
  return {
    task: next,
    scheduledAt,
    due,
    label: due ? taskLabel : `${Math.ceil((scheduledAt - now) / 60_000)} 分钟后 · ${taskLabel}`,
    others: count - 1,
  };
}
