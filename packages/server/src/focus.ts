import { randomUUID } from "node:crypto";
import {
  COMPLETION_GRACE_MS,
  FOCUS_BREAK_MS,
  FOCUS_WORK_MS,
  type CurrentTask,
  type FocusState,
} from "@mira-panel/shared";
import { DispatchCancelled, TaskApiError, type TaskApi } from "./data/superProductivity.ts";
import { MAX_DAY_MS, type FocusReview, type FocusSnapshot } from "./focusStore.ts";

const LOCK_GRACE_MS = 3 * 60_000;
const SWITCH_GRACE_MS = 60_000;
type Deferred = () => Promise<void>;
type Absence = {
  since: number;
  original: Promise<CurrentTask | null | undefined>;
  last: CurrentTask | null;
  cancel: () => void;
  processing: boolean;
  returnedAt?: number;
};

function defer(fn: Deferred, delayMs: number): () => void {
  const timer = setTimeout(() => {
    void fn().catch(() => console.warn("[mira-panel] Cannot process delayed focus stop"));
  }, delayMs);
  timer.unref();
  return () => clearTimeout(timer);
}

function localDay(ms: number): string {
  const date = new Date(ms);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((n, i) => String(n).padStart(i ? 2 : 4, "0"))
    .join("-");
}

function eligibleDuration(review: FocusReview): number | null {
  const { credit, startedAt, endedAt } = review;
  if (review.status !== "pending" || !credit || credit.attempted || endedAt === null) return null;
  if (localDay(startedAt) !== credit.date || localDay(endedAt) !== credit.date) return null;
  const duration = endedAt - startedAt;
  return duration > 0 && credit.baseline + duration <= MAX_DAY_MS ? duration : null;
}

export const IDLE_FOCUS: FocusState = { phase: "idle", startedAt: null, endsAt: null };
export type ScheduleAction = { kind: "snooze" | "clear-time"; id: string; scheduledAt: number };
type CompletionAction =
  | { kind: "done"; id: string }
  | { kind: "undo-done"; id: string; undoToken: string };
export type TaskAction =
  | CompletionAction
  | { kind: "start"; id: string }
  | { kind: "pause" }
  | { kind: "review"; startedAt: number; decision?: "credit" | "ignore" }
  | ScheduleAction;

export type ActionResult =
  | "ok"
  | "locked"
  | "busy"
  | "unavailable"
  | "uncertain"
  | "refresh-failed"
  | "save-failed"
  | "credited-resume-unconfirmed"
  | "credit-conflict"
  | "undo-conflict"
  | { result: "ok"; undoToken: string }
  | "schedule-conflict";

interface FocusDeps {
  api: Pick<TaskApi, "start" | "stop" | "done" | "undoDone" | "daySpent" | "addTime">;
  updateSchedule?: (
    action: ScheduleAction,
    target: number | null,
    mayDispatch: () => boolean,
  ) => Promise<ActionResult>;
  readCurrent: () => Promise<CurrentTask | null>;
  pollCurrent?: () => Promise<CurrentTask | null | undefined>;
  lastCurrent?: () => CurrentTask | null;
  refreshList: (id: string, expectPresent: boolean) => Promise<boolean>;
  refreshEffort: () => Promise<void>;
  canSelect: (id: string) => Promise<boolean>;
  locked: () => boolean;
  publish: () => void;
  store?: { initial: FocusSnapshot; save(state: FocusSnapshot): Promise<void> };
  now?: () => number;
  workMs?: number;
  breakMs?: number;
  schedule?: (fn: Deferred, delayMs: number) => () => void;
}

export function createFocus(deps: FocusDeps) {
  const now = deps.now ?? Date.now;
  let state: FocusSnapshot = deps.store?.initial ?? IDLE_FOCUS;
  let saved = state;
  let pending: { key: string; result: Promise<ActionResult> } | undefined;
  let operationVersion = 0;
  let unlockVersion = 0;
  const receipts = new Map<string, { token: string; doneOn: number; expiresAt: number }>();
  let away: Absence | undefined;
  const schedule = deps.schedule ?? defer;

  // Only a gap observed in this unlocked session can authorize an additive write.
  let gapSession: number | undefined;
  let cancelGap: (() => void) | undefined;

  function armGap(since: number) {
    cancelGap = schedule(
      async () => {
        await pending?.result;
        if (state.waitingSince !== since) return;
        // A missed or failed poll leaves the clock frozen until the next good sample.
        await observeTracker(deps.pollCurrent ?? deps.readCurrent, { publish: true });
      },
      Math.max(0, since + SWITCH_GRACE_MS - now()),
    );
  }
  if (state.waitingSince !== undefined) armGap(state.waitingSince);

  function update(next: FocusSnapshot, publish = true) {
    if (state === next) return;
    if (state.waitingSince !== next.waitingSince) {
      cancelGap?.();
      gapSession = undefined;
      if (next.waitingSince !== undefined) {
        gapSession = unlockVersion;
        armGap(next.waitingSince);
      }
    }
    state = next;
    if (publish) deps.publish();
  }

  function phaseSnapshot(phase: FocusState["phase"], duration?: number, at = now()): FocusSnapshot {
    // The target is display-only: neither it nor a refresh may change SP tracking.
    const { waitingSince: _, ...rest } = state;
    return {
      ...rest,
      phase,
      startedAt: duration === undefined ? null : at,
      endsAt: duration === undefined ? null : at + duration,
    };
  }

  function trackerSnapshot(
    active: CurrentTask | null,
    at: number,
    review?: FocusReview,
  ): FocusSnapshot {
    const { waitingSince, ...round } = state;
    if (active) {
      if (state.phase === "work" && waitingSince === undefined) return state;
      if (waitingSince !== undefined && at < waitingSince + SWITCH_GRACE_MS) return round;
      const interrupted = review?.credit?.round;
      if (state.phase !== "work" && interrupted && review?.endedAt != null) {
        // Keep credited lock time in the old round; exclude only the delay after unlock.
        const gap = Math.max(0, at - review.endedAt);
        return {
          ...round,
          phase: "work",
          startedAt: interrupted.startedAt + gap,
          endsAt: interrupted.endsAt + gap,
        };
      }
      // SP has no session timestamp. A new round starts at the first confirmed observation.
      return phaseSnapshot("work", deps.workMs ?? FOCUS_WORK_MS, at);
    }
    if (state.phase !== "work") return state;
    if (waitingSince === undefined) return { ...state, waitingSince: at };
    if (at < waitingSince + SWITCH_GRACE_MS) return state;
    return phaseSnapshot("break", deps.breakMs ?? FOCUS_BREAK_MS, waitingSince);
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

  function run(
    key: string,
    operation: () => Promise<ActionResult>,
    saveFocus = true,
  ): Promise<ActionResult> {
    operationVersion++;
    const result = Promise.resolve(pending?.result)
      .then(operation, operation)
      .then(async (outcome): Promise<ActionResult> => {
        return saveFocus && !(await save()) && outcome === "ok" ? "save-failed" : outcome;
      })
      .finally(() => {
        if (pending?.result === result) pending = undefined;
      });
    pending = { key, result };
    return result;
  }

  function updateReview(review?: FocusReview) {
    const { reviews: _, ...clock } = state;
    update(review ? { ...clock, reviews: [review] } : clock);
  }

  async function resolveReview(
    action: Extract<TaskAction, { kind: "review" }>,
  ): Promise<ActionResult> {
    const review = state.reviews?.[0];
    if (review?.startedAt !== action.startedAt || review.endedAt === null) return "unavailable";
    if (action.decision !== "credit") {
      updateReview();
      return "ok";
    }

    const duration = eligibleDuration(review);
    const credit = review.credit;
    if (!duration || !credit || !deps.store) return "credit-conflict";
    const version = unlockVersion;
    const mayDispatch = () => !deps.locked() && unlockVersion === version;
    const attempted: FocusReview = { ...review, credit: { ...credit, attempted: true } };
    const restore = () => updateReview(review);
    const checkSP = () => updateReview({ ...attempted, status: "check-sp" });

    // A process restart or an uncertain write must never replay an additive POST.
    updateReview(attempted);
    if (!(await save())) {
      restore();
      return "save-failed";
    }
    try {
      const [tracker, total] = await Promise.all([
        deps.readCurrent(),
        deps.api.daySpent(credit.taskId, credit.date),
      ]);
      if (!mayDispatch()) {
        restore();
        return "locked";
      }
      if (tracker?.id === credit.taskId || total !== credit.baseline) {
        checkSP();
        return "credit-conflict";
      }
    } catch {
      restore(); // The POST has not been attempted.
      return "unavailable";
    }
    try {
      const updated = await deps.api.addTime(credit.taskId, credit.date, duration, mayDispatch);
      if (updated !== credit.baseline + duration) {
        checkSP();
        return "uncertain";
      }
    } catch (err) {
      if (err instanceof DispatchCancelled) {
        restore();
        return "locked";
      }
      checkSP();
      return err instanceof TaskApiError && !err.uncertain ? "unavailable" : "uncertain";
    }
    updateReview();
    void deps.refreshEffort().catch(() => undefined);
    // The credit is final even if the tracker changed or the start cannot be verified.
    if (!mayDispatch()) return "credited-resume-unconfirmed";
    const active = await deps.readCurrent().catch(() => undefined);
    if (!mayDispatch() || active === undefined) return "credited-resume-unconfirmed";
    if (active) {
      if (active.id !== credit.taskId) return "credited-resume-unconfirmed";
      update(trackerSnapshot(active, now(), review));
      return "ok";
    }
    const resumed = await track({ kind: "start", id: credit.taskId }, mayDispatch, { review });
    return resumed === "ok" ? "ok" : "credited-resume-unconfirmed";
  }

  async function completion(action: CompletionAction, version: number): Promise<ActionResult> {
    const unlocked = () => !deps.locked() && version === unlockVersion;
    if (!unlocked()) return "locked";
    const { id } = action;
    for (const [key, receipt] of receipts) if (now() >= receipt.expiresAt) receipts.delete(key);
    if (action.kind === "undo-done") {
      const receipt = receipts.get(id);
      if (!receipt || receipt.token !== action.undoToken) return "undo-conflict";
      receipts.delete(id); // Consume before any await; ambiguous writes must never be replayed.
      let restored: Awaited<ReturnType<TaskApi["undoDone"]>>;
      try {
        restored = await deps.api.undoDone(
          id,
          receipt.doneOn,
          () => unlocked() && now() < receipt.expiresAt,
        );
      } catch (err) {
        if (err instanceof DispatchCancelled) return unlocked() ? "undo-conflict" : "locked";
        if (err instanceof TaskApiError && !err.uncertain) return "unavailable";
        await deps.refreshList(id, true);
        return "uncertain";
      }
      if (restored === "conflict") return "undo-conflict";
      const listed = await deps.refreshList(id, true);
      return restored === "restored" && listed ? "ok" : "refresh-failed";
    }
    if (!(await deps.canSelect(id))) return "unavailable";
    if (!unlocked()) return "locked";
    receipts.delete(id);
    let doneOn: number | null;
    try {
      doneOn = await deps.api.done(id, unlocked);
    } catch (err) {
      if (err instanceof DispatchCancelled) return "locked";
      return err instanceof TaskApiError && err.uncertain ? "uncertain" : "unavailable";
    }
    const [confirmed] = await Promise.all([
      deps.refreshList(id, false),
      deps.readCurrent().then(
        (active) => {
          if (unlocked()) update(trackerSnapshot(active, now()));
        },
        () => undefined,
      ),
    ]);
    if (!confirmed) return "refresh-failed";
    if (doneOn === null || !unlocked()) return "ok";
    const token = randomUUID();
    receipts.set(id, { token, doneOn, expiresAt: now() + COMPLETION_GRACE_MS });
    return { result: "ok", undoToken: token };
  }

  async function execute(
    action: Exclude<TaskAction, ScheduleAction | CompletionAction>,
  ): Promise<ActionResult> {
    if (deps.locked()) return "locked";
    if (action.kind === "review") return resolveReview(action);
    const session = unlockVersion;
    const unlocked = () => !deps.locked() && session === unlockVersion;
    const requestedAt = now();
    if ("id" in action && !(await deps.canSelect(action.id))) return "unavailable";
    if (action.kind === "pause" && (state.phase === "break" || state.waitingSince !== undefined)) {
      try {
        if (!(await deps.readCurrent())) {
          if (!unlocked()) return "locked";
          if (state.phase !== "break")
            update(phaseSnapshot("break", deps.breakMs ?? FOCUS_BREAK_MS));
          return "ok";
        }
      } catch {
        return "unavailable";
      }
    }
    return track(action, unlocked, { requestedAt });
  }

  async function track(
    action: Extract<TaskAction, { kind: "start" | "pause" }>,
    mayDispatch: () => boolean,
    { requestedAt, review }: { requestedAt?: number; review?: FocusReview },
  ): Promise<ActionResult> {
    if (!mayDispatch()) return "locked";
    try {
      if (action.kind === "start") await deps.api.start(action.id, mayDispatch);
      else await deps.api.stop(mayDispatch);
    } catch (err) {
      if (err instanceof DispatchCancelled) return "locked";
      if (err instanceof TaskApiError && !err.uncertain) return "unavailable";
      // For a lost resume acknowledgement, confirm the tracker without replaying start.
      if (!review) {
        update(phaseSnapshot("uncertain"));
        await deps.readCurrent().catch(() => null);
        return "uncertain";
      }
    }

    try {
      const current = await deps.readCurrent();
      if (
        action.kind === "start" &&
        current &&
        (current.id === action.id || current.parentId === action.id)
      ) {
        const since = state.waitingSince;
        const canCredit = gapSession === unlockVersion;
        const at = since !== undefined && requestedAt !== undefined ? requestedAt : now();
        update(trackerSnapshot(current, at, review));
        // SP may start a child of the selected task. Only credit the confirmed
        // tracker, never a desktop observation or an automatic lock-review resume.
        if (
          canCredit &&
          requestedAt !== undefined &&
          since !== undefined &&
          at > since &&
          at - since < SWITCH_GRACE_MS &&
          localDay(since) === localDay(at) &&
          mayDispatch()
        ) {
          try {
            await deps.api.addTime(current.id, localDay(at), at - since, mayDispatch);
            void deps.refreshEffort().catch(() => undefined);
          } catch {
            // The start succeeded. Never retry an additive POST with an uncertain result.
            console.warn("[mira-panel] Cannot confirm task switch credit");
          }
        }
        return "ok";
      }
      if (action.kind === "pause" && !current) {
        update(phaseSnapshot("break", deps.breakMs ?? FOCUS_BREAK_MS));
        return "ok";
      }
    } catch {
      // Acknowledged writes may have landed even if their readback failed.
    }
    update(phaseSnapshot("uncertain"));
    return "refresh-failed";
  }

  async function processAbsence(absence: Absence): Promise<ActionResult> {
    const stillAway = () => away === absence && deps.locked();
    // A restored, unfinished review is not permission to try another stop.
    if (!stillAway() || state.reviews?.[0]?.endedAt === null) return "ok";
    const original = await absence.original;
    if (!stillAway() || original === null) return "ok";
    if (!original && !absence.last && state.phase !== "work" && state.phase !== "uncertain") {
      return "ok";
    }
    const before = state;
    const title = (original ?? absence.last)?.title;
    const review: FocusReview = {
      startedAt: Math.max(absence.since, now()),
      endedAt: null,
      status: "check-sp",
      ...(title ? { taskTitle: title.slice(0, 500) } : {}),
    };
    updateReview(review);
    if (!original) return "ok";
    const reserved = await save();
    if (!stillAway()) {
      update(before);
      return "ok";
    }
    if (!reserved) return "save-failed";
    const current = await deps.readCurrent().catch(() => undefined);
    // SP already stopped or switched tasks; drop the provisional review.
    if (!stillAway() || (current !== undefined && current?.id !== original.id)) {
      update(before);
      return "ok";
    }
    if (!current) return "unavailable";
    try {
      // The unconditional SP stop cannot be recalled after dispatch. The
      // adapter checks the token again after resolving its credentials.
      await deps.api.stop(stillAway);
    } catch (err) {
      if (err instanceof DispatchCancelled) {
        update(before);
        return "ok";
      }
      await deps.readCurrent().catch(() => undefined);
      return "uncertain";
    }
    const stoppedAt = now();
    if ((await deps.readCurrent().catch(() => undefined)) !== null) return "uncertain";

    const date = localDay(stoppedAt);
    const baseline = stillAway()
      ? await deps.api.daySpent(current.id, date).catch(() => null)
      : null;
    const status =
      absence.returnedAt !== undefined && absence.returnedAt <= stoppedAt ? "check-sp" : "pending";
    const round =
      before.phase === "work" && before.startedAt !== null && before.endsAt !== null
        ? { startedAt: before.startedAt, endsAt: before.endsAt }
        : undefined;
    const credit =
      baseline !== null && status === "pending" && stillAway()
        ? { taskId: current.id, date, baseline, ...(round ? { round } : {}) }
        : undefined;
    // The grace period was already recorded by SP. Count only from its ack.
    update({
      ...IDLE_FOCUS,
      reviews: [{ ...review, startedAt: stoppedAt, status, ...(credit ? { credit } : {}) }],
    });
    return "ok";
  }

  async function observeTracker(
    readTracker: () => Promise<CurrentTask | null | undefined>,
    { publish = false } = {},
  ): Promise<void> {
    if (deps.locked() || away || pending) return;
    const version = operationVersion;
    const session = unlockVersion;
    const active = await readTracker();
    const valid = () => !deps.locked() && !away && session === unlockVersion;
    // An unavailable tracker is not an empty tracker. Discard reads spanning a write or lock.
    if (active === undefined || version !== operationVersion || !valid()) return;
    const next = trackerSnapshot(active, now());
    if (next === state) return;
    await run("observe", async () => {
      if (!valid()) return "locked";
      update(next, publish);
      return "ok";
    });
  }

  return {
    snapshot(): FocusState {
      const { reviews, ...clock } = state;
      const review = reviews?.[0];
      if (!review) return clock;
      const { credit: _, ...visible } = review;
      return {
        ...clock,
        review: {
          ...visible,
          ...(deps.store && eligibleDuration(review) ? { canCredit: true } : {}),
        },
      };
    },
    observeTracker,
    execute(action: TaskAction): Promise<ActionResult> {
      if (deps.locked()) return Promise.resolve("locked");
      if (action.kind === "done" || action.kind === "undo-done") {
        // Joining another request would hand its private receipt to a second page.
        if (pending) return Promise.resolve("busy");
        const version = unlockVersion;
        return run(action.kind, () => completion(action, version));
      }
      if ("scheduledAt" in action) {
        const key = `${action.kind}:${action.id}:${action.scheduledAt}`;
        if (pending) return pending.key === key ? pending.result : Promise.resolve("busy");
        const version = unlockVersion;
        const target = action.kind === "snooze" ? now() + 15 * 60_000 : null;
        const mayDispatch = () => !deps.locked() && unlockVersion === version;
        return run(
          key,
          async () => {
            if (!mayDispatch()) return "locked";
            return (await deps.updateSchedule?.(action, target, mayDispatch)) ?? "unavailable";
          },
          false,
        );
      }
      const key =
        action.kind === "review"
          ? `review:${action.startedAt}:${action.decision ?? "ignore"}`
          : `${action.kind}:${"id" in action ? action.id : ""}`;
      if (pending) return pending.key === key ? pending.result : Promise.resolve("busy");
      return run(key, () => execute(action));
    },
    async leave(): Promise<void> {
      // Explicit signals arm the grace period; expiry and disconnect do not.
      if (away || !deps.locked()) return;
      const absence: Absence = {
        since: now(),
        last: deps.lastCurrent?.() ?? null,
        original: deps.readCurrent().catch(() => undefined),
        cancel: () => undefined,
        processing: false,
      };
      away = absence;
      absence.cancel = schedule(async () => {
        if (away !== absence || !deps.locked()) return;
        absence.processing = true;
        await run("leave", () => processAbsence(absence));
      }, LOCK_GRACE_MS);
      // Ignore even on a short lock with no new stop. Serialize behind any in-flight
      // credit or return, but keep an open interval restored after a restart.
      if (state.reviews?.[0]?.endedAt != null || pending?.key === "return") {
        await run("ignore-previous", async () => {
          if (state.reviews?.[0]?.endedAt != null) updateReview();
          return "ok";
        });
      }
    },
    async returned(): Promise<void> {
      const endedAt = now();
      unlockVersion++;
      receipts.clear();
      const absence = away;
      away = undefined;
      if (absence) {
        absence.returnedAt = endedAt;
        absence.cancel();
      }
      if (!absence?.processing && state.reviews?.[0]?.endedAt !== null) return;
      await run("return", async () => {
        const review = state.reviews?.[0];
        if (review?.endedAt === null) {
          updateReview({ ...review, endedAt: Math.max(endedAt, review.startedAt) });
        }
        return "ok";
      });
    },
  };
}

export type FocusController = ReturnType<typeof createFocus>;
