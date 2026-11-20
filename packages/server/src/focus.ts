import {
  FOCUS_BREAK_MS,
  FOCUS_WORK_MS,
  type CurrentTask,
  type FocusState,
} from "@mira-panel/shared";
import { TaskApiError, type TaskApi } from "./data/superProductivity.ts";
import type { FocusReview, FocusSnapshot } from "./focusStore.ts";

export const IDLE_FOCUS: FocusState = { phase: "idle", startedAt: null, endsAt: null };
export type TaskAction =
  | { kind: "start" | "done"; id: string }
  | { kind: "pause" }
  | { kind: "review"; startedAt: number };

export type ActionResult =
  | "ok"
  | "locked"
  | "busy"
  | "unavailable"
  | "uncertain"
  | "refresh-failed"
  | "save-failed";

interface FocusDeps {
  api: Pick<TaskApi, "start" | "stop" | "done">;
  readCurrent: () => Promise<CurrentTask | null>;
  lastCurrent?: () => CurrentTask | null;
  refreshList: (id: string) => Promise<boolean>;
  canSelect: (id: string) => Promise<boolean>;
  locked: () => boolean;
  publish: () => void;
  store?: { initial: FocusSnapshot; save(state: FocusSnapshot): Promise<void> };
  now?: () => number;
  workMs?: number;
  breakMs?: number;
}

export function createFocus(deps: FocusDeps) {
  const now = deps.now ?? Date.now;
  let state: FocusSnapshot = deps.store?.initial ?? IDLE_FOCUS;
  let saved = state;
  let pending: { key: string; result: Promise<ActionResult> } | undefined;
  let operationVersion = 0;
  let away: { startedAt: number } | undefined;

  function update(next: FocusSnapshot) {
    state = next;
    deps.publish();
  }

  function set(phase: FocusState["phase"], duration?: number, publish = true) {
    // The target is display-only: neither it nor a refresh may change SP tracking.
    const startedAt = duration === undefined ? null : now();
    const endsAt = startedAt === null ? null : startedAt + duration!;
    const next = { ...state, phase, startedAt, endsAt };
    if (publish) update(next);
    else state = next;
  }

  function canAdoptActiveRound(): boolean {
    return !deps.locked() && !away && !pending && state.phase !== "work";
  }

  async function save(): Promise<boolean> {
    if (!deps.store || saved === state) return true;
    try {
      await deps.store.save(state);
      saved = state;
      return true;
    } catch {
      // SP may already have accepted the command; never replay it to retry a save.
      console.warn("[mira-panel] Cannot save focus snapshot");
      return false;
    }
  }

  function run(key: string, operation: () => Promise<ActionResult>): Promise<ActionResult> {
    operationVersion++;
    const result = Promise.resolve(pending?.result)
      .then(operation, operation)
      .then(async (outcome): Promise<ActionResult> => {
        return !(await save()) && outcome === "ok" ? "save-failed" : outcome;
      })
      .finally(() => {
        if (pending?.result === result) pending = undefined;
      });
    pending = { key, result };
    return result;
  }

  async function execute(action: TaskAction): Promise<ActionResult> {
    if (deps.locked()) return "locked";
    if (action.kind === "review") {
      const { reviews = [], ...clock } = state;
      const [review, ...remaining] = reviews;
      if (review?.startedAt !== action.startedAt || review.endedAt === null) return "unavailable";
      update(remaining.length ? { ...clock, reviews: remaining } : clock);
      return "ok";
    }
    if ("id" in action && !(await deps.canSelect(action.id))) return "unavailable";
    if (action.kind === "pause" && state.phase === "break") {
      try {
        if (!(await deps.readCurrent())) return "ok";
      } catch {
        return "unavailable";
      }
    }
    if (deps.locked()) return "locked";
    if (action.kind === "done") {
      try {
        await deps.api.done(action.id);
      } catch (err) {
        return err instanceof TaskApiError && err.uncertain ? "uncertain" : "unavailable";
      }
      const [ok] = await Promise.all([
        deps.refreshList(action.id),
        deps.readCurrent().catch(() => null),
      ]);
      return ok ? "ok" : "refresh-failed";
    }

    try {
      if (action.kind === "start") await deps.api.start(action.id);
      else await deps.api.stop();
    } catch (err) {
      if (!(err instanceof TaskApiError) || err.uncertain) {
        set("uncertain");
        await deps.readCurrent().catch(() => null);
        return "uncertain";
      }
      return "unavailable";
    }

    try {
      const current = await deps.readCurrent();
      if (
        action.kind === "start" &&
        current &&
        (current.id === action.id || current.parentId === action.id)
      ) {
        if (state.phase !== "work") set("work", deps.workMs ?? FOCUS_WORK_MS);
        return "ok";
      }
      if (action.kind === "pause" && !current) {
        set("break", deps.breakMs ?? FOCUS_BREAK_MS);
        return "ok";
      }
    } catch {
      // Acknowledged writes may have landed even if their readback failed.
    }
    set("uncertain");
    return "refresh-failed";
  }

  return {
    snapshot(): FocusState {
      const { reviews, ...clock } = state;
      return reviews?.length ? { ...clock, review: reviews[0] } : clock;
    },
    async adoptActiveRound(readTracker: () => Promise<CurrentTask | null>): Promise<void> {
      if (!canAdoptActiveRound()) return;
      const version = operationVersion;
      const active = await readTracker();
      // Don't apply an observation across an explicit pause, start or lock.
      if (!active || version !== operationVersion || !canAdoptActiveRound()) return;
      await run("adopt", async () => {
        if (deps.locked()) return "locked";
        // SP provides no session start timestamp. Start the local clock at
        // observation, not at an invented time based on cumulative task totals.
        // The focus source reading this snapshot will broadcast the update.
        set("work", deps.workMs ?? FOCUS_WORK_MS, false);
        return "ok";
      });
    },
    execute(action: TaskAction): Promise<ActionResult> {
      if (deps.locked()) return Promise.resolve("locked");
      const key = `${action.kind}:${"id" in action ? action.id : "startedAt" in action ? action.startedAt : ""}`;
      if (pending) return pending.key === key ? pending.result : Promise.resolve("busy");
      return run(key, () => execute(action));
    },
    async leave(): Promise<void> {
      // One attempt per explicit absence. Lease expiry never calls this method.
      if (away) return;
      const absence = { startedAt: now() };
      away = absence;
      await run("leave", async () => {
        // An open snapshot after restart is a reminder, not permission to replay a stop.
        const previous = state.reviews ?? [];
        if (previous.at(-1)?.endedAt === null) return "ok";
        const last = deps.lastCurrent?.();
        let current: CurrentTask | null = null;
        try {
          if (away === absence && deps.locked()) current = await deps.readCurrent();
        } catch {
          // Preserve the need to review when SP is asleep or the tunnel is gone.
        }
        if (!current && !last && state.phase !== "work" && state.phase !== "uncertain") return "ok";
        const review: FocusReview = {
          startedAt: absence.startedAt,
          endedAt: null,
          status: "check-sp",
        };
        const title = (current ?? last)?.title;
        if (title) review.taskTitle = title.slice(0, 500);
        // The local focus round is over; the review and SP tracker independently
        // say whether we confirmed the upstream stop.
        update({ ...IDLE_FOCUS, reviews: [...previous, review] });
        if (!current || away !== absence || !deps.locked()) return "ok";

        // SP's stop has no conditional task ID. Use a fresh read, one attempt,
        // and read back null; never retry an ambiguous stop.
        const saving = save();
        let stopped = false;
        try {
          await deps.api.stop();
          stopped = (await deps.readCurrent()) === null;
        } catch {
          await deps.readCurrent().catch(() => null);
        }
        await saving;
        if (stopped) update({ ...state, reviews: [...previous, { ...review, status: "pending" }] });
        return "ok";
      });
    },
    async returned(): Promise<void> {
      const endedAt = now();
      const wasAway = !!away;
      away = undefined;
      if (!wasAway && state.reviews?.at(-1)?.endedAt !== null) return;
      await run("return", async () => {
        const reviews = state.reviews ?? [];
        const review = reviews.at(-1);
        if (review?.endedAt === null) {
          update({
            ...state,
            reviews: [
              ...reviews.slice(0, -1),
              { ...review, endedAt: Math.max(endedAt, review.startedAt) },
            ],
          });
        }
        return "ok";
      });
    },
  };
}

export type FocusController = ReturnType<typeof createFocus>;
