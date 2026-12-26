import assert from "node:assert/strict";
import { test } from "node:test";
import { focusReadout, type CurrentTask } from "@mira-panel/shared";
import { DispatchCancelled, TaskApiError } from "./data/superProductivity.ts";
import { createFocus } from "./focus.ts";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultFocusFile, openFocusStore } from "./focusStore.ts";

function fixture(
  store?: Awaited<ReturnType<typeof openFocusStore>>,
  updateSchedule?: Parameters<typeof createFocus>[0]["updateSchedule"],
  completionApi?: Partial<Pick<Parameters<typeof createFocus>[0]["api"], "done" | "undoDone">>,
) {
  const worklog: [string, number][] = [];
  let now = 0;
  let began = 0;
  let current: CurrentTask | null = null;
  let locked = false;
  let loseReadbackOnStop = false;
  let offline = false;
  let starts = 0;
  let stops = 0;
  let done = 0;
  let readback = true;
  let grace: { at: number; run: () => Promise<void> } | undefined;
  let beforeStop: (() => Promise<void>) | undefined;
  let baseline: number | null = 0;
  let addTimeout = false;
  let beforeStart: (() => void) | undefined;
  const credits: { id: string; date: string; duration: number }[] = [];
  let effortRefreshes = 0;
  const log = () => {
    if (current) worklog.push([current.id, now - began]);
  };
  const focus = createFocus({
    store,
    updateSchedule,
    api: {
      async start(id, mayDispatch) {
        beforeStart?.();
        if (mayDispatch && !mayDispatch()) throw new DispatchCancelled();
        starts++;
        log();
        began = now;
        current = { id, title: id };
      },
      async stop(mayDispatch) {
        if (beforeStop) await beforeStop();
        if (mayDispatch && !mayDispatch()) throw new DispatchCancelled();
        stops++;
        log();
        current = null;
        if (loseReadbackOnStop) offline = true;
      },
      async done(id) {
        if (current?.id === id) {
          log();
          current = null;
        }
        done++;
        return done;
      },
      async undoDone() {
        return "restored";
      },
      ...completionApi,
      async daySpent() {
        return baseline;
      },
      async addTime(id, date, duration, mayDispatch) {
        if (mayDispatch && !mayDispatch()) throw new DispatchCancelled();
        credits.push({ id, date, duration });
        baseline = (baseline ?? 0) + duration;
        if (addTimeout) throw new TaskApiError("timeout", true);
        return baseline;
      },
    },
    async readCurrent() {
      if (offline) throw new TaskApiError("offline");
      return current;
    },
    async refreshList() {
      return readback;
    },
    async refreshEffort() {
      effortRefreshes++;
    },
    schedule(run, delay) {
      const timer = { at: now + delay, run };
      grace = timer;
      return () => {
        if (grace === timer) grace = undefined;
      };
    },
    async canSelect(id) {
      return id !== "missing";
    },
    locked: () => locked,
    publish: () => {},
    now: () => now,
  });
  return {
    focus,
    worklog,
    credits,
    refreshes: () => effortRefreshes,
    setBaseline: (value: number | null) => {
      baseline = value;
    },
    beforeStart: (fn: () => void) => {
      beforeStart = fn;
    },
    timeoutOnAdd: () => {
      addTimeout = true;
    },
    beforeStop: (fn: () => Promise<void>) => {
      beforeStop = fn;
    },
    async fireGrace() {
      if (!grace || now < grace.at) return;
      const { run } = grace;
      grace = undefined;
      await run();
    },
    lock: () => {
      locked = true;
    },
    unlock: () => {
      locked = false;
    },
    loseReadbackOnStop: () => {
      loseReadbackOnStop = true;
    },
    setExternalTask(id: string) {
      current = { id, title: id };
    },
    tracked: () => current?.id ?? null,
    failReadback: () => {
      readback = false;
    },
    calls: () => ({ starts, stops, done }),
    at(minute: number) {
      now = minute * 60_000;
    },
  };
}

async function complete(f: ReturnType<typeof fixture>, id = "task") {
  const response = await f.focus.execute({ kind: "done", id });
  assert.ok(typeof response === "object" && response.result === "ok");
  return { kind: "undo-done" as const, id, undoToken: response.undoToken };
}

test("completion receipts are per occurrence and task, single use, and private to the winning write", async () => {
  const calls: [string, number][] = [];
  const f = fixture(undefined, undefined, {
    async undoDone(id, marker) {
      calls.push([id, marker]);
      return "restored";
    },
  });
  const pending = complete(f, "A");
  assert.equal(await f.focus.execute({ kind: "done", id: "A" }), "busy");
  const old = await pending;
  const a = await complete(f, "A");
  const b = await complete(f, "B");
  for (const action of [old, { ...a, id: "B" }, { ...b, undoToken: "unknown" }]) {
    assert.equal(await f.focus.execute(action), "undo-conflict");
  }
  const undo = f.focus.execute(a);
  assert.equal(await f.focus.execute(a), "busy");
  assert.equal(await undo, "ok");
  assert.equal(await f.focus.execute(a), "undo-conflict");
  assert.equal(await f.focus.execute(b), "ok");
  assert.deepEqual(calls, [
    ["A", 2],
    ["B", 3],
  ]);
});

test("expiry and lock generations reject receipts before and during undo preflight", async () => {
  for (const when of ["before", "in-flight"]) {
    for (const reason of ["expired", "relocked"]) {
      let enter!: () => void, resume!: () => void;
      const started = new Promise<void>((resolve) => {
        enter = resolve;
      });
      const release = new Promise<void>((resolve) => {
        resume = resolve;
      });
      let attempts = 0;
      const f = fixture(undefined, undefined, {
        async undoDone(_id, _marker, mayDispatch) {
          attempts++;
          enter();
          await release;
          if (!mayDispatch()) throw new DispatchCancelled();
          return assert.fail("Stale undo reached SP");
        },
      });
      const action = await complete(f);
      const invalidate = async () => {
        if (reason === "expired") f.at(0.25);
        else {
          f.lock();
          if (when === "before") assert.equal(await f.focus.execute(action), "locked");
          f.unlock();
          await f.focus.returned();
        }
      };
      if (when === "before") await invalidate();
      const result = f.focus.execute(action);
      if (when === "in-flight") {
        await started;
        await invalidate();
      }
      resume();
      assert.equal(
        await result,
        when === "in-flight" && reason === "relocked" ? "locked" : "undo-conflict",
      );
      assert.equal(attempts, when === "before" ? 0 : 1);
    }
  }
});

test("a lock cycle after an accepted completion cannot issue a new-generation receipt", async () => {
  const f = fixture(undefined, undefined, {
    async done() {
      f.lock();
      f.unlock();
      await f.focus.returned();
      return 42;
    },
  });
  assert.equal(await f.focus.execute({ kind: "done", id: "task" }), "ok");
});

test("unverified restorations and ambiguous writes are not acknowledged or replayed", async () => {
  for (const failure of ["task", "list", "timeout"]) {
    const f = fixture(undefined, undefined, {
      async undoDone() {
        if (failure === "timeout") throw new TaskApiError("timeout", true);
        return failure === "task" ? "unverified" : "restored";
      },
    });
    const undo = await complete(f);
    if (failure === "list") f.failReadback();
    assert.equal(
      await f.focus.execute(undo),
      failure === "timeout" ? "uncertain" : "refresh-failed",
    );
    assert.equal(await f.focus.execute(undo), "undo-conflict");
  }
});

test("schedule writes share the action gate without changing focus, and do not survive a relock", async () => {
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const attempts: Array<number | null> = [];
  const f = fixture(undefined, async (_action, target, mayDispatch) => {
    await hold;
    if (!mayDispatch()) return "locked";
    attempts.push(target);
    return "ok";
  });
  const scheduledAt = 8 * 60_000;
  f.at(10);
  const snooze = { kind: "snooze", id: "task", scheduledAt } as const;
  const pending = f.focus.execute(snooze);
  assert.equal(f.focus.execute(snooze), pending);
  assert.equal(await f.focus.execute({ ...snooze, scheduledAt: 9 * 60_000 }), "busy");
  assert.equal(await f.focus.execute({ kind: "start", id: "task" }), "busy");
  f.lock();
  f.unlock();
  await f.focus.returned();
  release();
  assert.equal(await pending, "locked");
  assert.deepEqual(attempts, []);
  const before = f.focus.snapshot();
  assert.equal(await f.focus.execute(snooze), "ok");
  assert.equal(await f.focus.execute({ ...snooze, kind: "clear-time" }), "ok");
  assert.deepEqual(attempts, [25 * 60_000, null]);
  assert.deepEqual(f.focus.snapshot(), before);
  assert.deepEqual(f.calls(), { starts: 0, stops: 0, done: 0 });
});

test("an active desktop task starts a local clock once, without restarting the SP timer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-adopt-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const first = fixture(await openFocusStore(file));
  first.at(10);
  const tracker = async () => ({ id: "sp-task", title: "Already tracking" });
  await first.focus.observeTracker(tracker);
  const start = first.focus.snapshot();
  assert.deepEqual(start, { phase: "work", startedAt: 10 * 60_000, endsAt: 35 * 60_000 });
  first.at(15);
  await first.focus.observeTracker(tracker);
  assert.deepEqual(first.focus.snapshot(), start);
  assert.deepEqual(first.calls(), { starts: 0, stops: 0, done: 0 });
  const restarted = fixture(await openFocusStore(file));
  restarted.at(15);
  await restarted.focus.observeTracker(tracker);
  assert.equal(focusReadout(restarted.focus.snapshot(), 15 * 60_000).elapsed, 5);
  assert.deepEqual(restarted.calls(), { starts: 0, stops: 0, done: 0 });
});

test("a tracker observation cannot start a round while locked or after a conflicting pause", async () => {
  const f = fixture();
  f.lock();
  let reads = 0;
  await f.focus.observeTracker(async () => {
    reads++;
    return null;
  });
  assert.equal(reads, 0);
  f.unlock();
  let report!: (task: CurrentTask) => void;
  const adoption = f.focus.observeTracker(
    () =>
      new Promise((resolve) => {
        report = resolve;
      }),
  );
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  report({ id: "old-task", title: "Stale observation" });
  await adoption;
  assert.equal(f.focus.snapshot().phase, "break");
});

test("XDG snapshots restore work and break across restart without SP writes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  assert.equal(file, join(dir, "mira-panel/focus.json"));
  assert.equal(defaultFocusFile("relative", dir), join(dir, ".local/state/mira-panel/focus.json"));
  const first = fixture(await openFocusStore(file));
  assert.equal(first.focus.snapshot().phase, "idle");
  first.at(10);
  assert.equal(await first.focus.execute({ kind: "start", id: "A" }), "ok");
  const second = fixture(await openFocusStore(file));
  second.at(60);
  assert.deepEqual(second.focus.snapshot(), first.focus.snapshot());
  assert.deepEqual(second.calls(), { starts: 0, stops: 0, done: 0 });
  assert.equal(await second.focus.execute({ kind: "pause" }), "ok");
  const third = fixture(await openFocusStore(file));
  third.at(90);
  assert.equal(third.focus.snapshot().phase, "break");
  assert.deepEqual(third.focus.snapshot(), second.focus.snapshot());
  assert.deepEqual(third.calls(), { starts: 0, stops: 0, done: 0 });
  for (const invalid of ["{", JSON.stringify({ phase: "work", startedAt: 10, endsAt: 0 })]) {
    await writeFile(file, invalid);
    assert.equal((await openFocusStore(file)).initial.phase, "idle");
  }
});

test("explicit lock stops the active task once and persists a review through restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-focus-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const f = fixture(await openFocusStore(file));
  await f.focus.execute({ kind: "start", id: "A" });
  f.at(12);
  f.lock();
  await f.focus.leave();
  f.at(14.99);
  await f.focus.leave(); // duplicates do not extend the first deadline
  await f.fireGrace();
  assert.equal(f.calls().stops, 0);
  f.at(15);
  await f.fireGrace();
  assert.equal(f.focus.snapshot().phase, "idle");
  assert.equal(f.tracked(), null);
  assert.deepEqual(f.worklog, [["A", 15 * 60_000]]);
  assert.equal(f.calls().stops, 1);
  const review = { status: "pending", taskTitle: "A", startedAt: 15 * 60_000, endedAt: null };
  assert.deepEqual(f.focus.snapshot().review, review);
  assert.equal(await f.focus.execute({ kind: "review", startedAt: review.startedAt }), "locked");

  const next = fixture(await openFocusStore(file));
  next.lock();
  await next.focus.leave(); // a restored open interval never replays the stop
  next.at(30);
  await next.fireGrace();
  next.unlock();
  await next.focus.returned();
  assert.deepEqual(next.focus.snapshot().review, {
    ...review,
    status: "check-sp",
    endedAt: 30 * 60_000,
  });
  const reopened = fixture(await openFocusStore(file));
  assert.deepEqual(reopened.focus.snapshot(), next.focus.snapshot());
  assert.deepEqual(next.calls(), { starts: 0, stops: 0, done: 0 });
  assert.equal(await next.focus.execute({ kind: "review", startedAt: 1 }), "unavailable");
  assert.equal(await next.focus.execute({ kind: "review", startedAt: review.startedAt }), "ok");
  assert.equal((await openFocusStore(file)).initial.reviews, undefined);
  assert.deepEqual(next.calls(), { starts: 0, stops: 0, done: 0 });
});

test("a second lock ignores the older review and only offers the latest interval", async () => {
  const f = fixture();
  for (const [minute, id] of [
    [10, "A"],
    [40, "B"],
  ] as const) {
    f.at(minute - 1);
    await f.focus.execute({ kind: "start", id });
    f.at(minute);
    f.lock();
    await f.focus.leave();
    f.at(minute + 3);
    await f.fireGrace();
    f.at(minute + 15);
    f.unlock();
    await f.focus.returned();
  }
  assert.equal(await f.focus.execute({ kind: "review", startedAt: 13 * 60_000 }), "unavailable");
  assert.deepEqual(f.focus.snapshot().review, {
    startedAt: 43 * 60_000,
    endedAt: 55 * 60_000,
    status: "pending",
    taskTitle: "B",
  });
  assert.equal(await f.focus.execute({ kind: "review", startedAt: 43 * 60_000 }), "ok");
  assert.equal(f.focus.snapshot().review, undefined);
  assert.deepEqual(f.calls(), { starts: 2, stops: 2, done: 0 });
});

test("away without an active task does not stop SP or create a review", async () => {
  const f = fixture();
  f.lock();
  await f.focus.leave();
  f.at(3);
  await f.fireGrace();
  f.unlock();
  await f.focus.returned();
  assert.equal(f.focus.snapshot().review, undefined);
  assert.equal(f.calls().stops, 0);
});

test("unconfirmed stop leaves a manual review and does not retry", async () => {
  const f = fixture();
  f.setExternalTask("external");
  f.loseReadbackOnStop();
  f.lock();
  await f.focus.leave();
  f.at(3);
  await f.fireGrace();
  f.unlock();
  await f.focus.returned();
  assert.equal(f.focus.snapshot().review?.status, "check-sp");
  assert.equal(f.focus.snapshot().phase, "idle");
  assert.deepEqual(f.calls(), { starts: 0, stops: 1, done: 0 });
});

test("an immediate return does not send a delayed stop into a new unlocked session", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.at(12);
  f.lock();
  const leave = f.focus.leave();
  f.unlock();
  const back = f.focus.returned();
  await Promise.all([leave, back]);
  f.at(20);
  await f.fireGrace();
  assert.equal(f.focus.snapshot().review, undefined);
  assert.equal(f.focus.snapshot().startedAt, 0);
  assert.equal(f.calls().stops, 0);
  assert.equal(f.tracked(), "A");
});

test("return and relock during transport preparation cannot dispatch the old stop", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  let allowDispatch!: () => void;
  let reached!: () => void;
  const preparing = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    allowDispatch = resolve;
  });
  f.beforeStop(async () => {
    reached();
    await gate;
  });
  f.lock();
  await f.focus.leave();
  f.at(3);
  const delayed = f.fireGrace();
  await preparing;
  f.unlock();
  const returning = f.focus.returned();
  f.lock();
  const relock = f.focus.leave();
  allowDispatch();
  await Promise.all([delayed, returning, relock]);
  assert.equal(f.tracked(), "A");
  assert.equal(f.calls().stops, 0);
  assert.equal(f.focus.snapshot().review, undefined);
});

test("a task changed in SP during grace is not stopped by the pending lock", async () => {
  const f = fixture();
  f.setExternalTask("old");
  f.lock();
  await f.focus.leave();
  f.setExternalTask("new");
  f.at(3);
  await f.fireGrace();
  assert.equal(f.tracked(), "new");
  assert.equal(f.calls().stops, 0);
  assert.equal(f.focus.snapshot().review, undefined);
});

const noon = new Date(2026, 10, 20, 12).getTime() / 60_000;

async function returnedFromLock(f: ReturnType<typeof fixture>, lockAt = noon) {
  f.setExternalTask("original");
  f.at(lockAt);
  f.lock();
  await f.focus.leave();
  f.at(lockAt + 3);
  await f.fireGrace();
  f.at(lockAt + 20);
  f.unlock();
  await f.focus.returned();
  const review = f.focus.snapshot().review;
  assert.ok(review);
  return { kind: "review", startedAt: review.startedAt, decision: "credit" } as const;
}

const memoryStore = () => ({
  initial: { phase: "idle" as const, startedAt: null, endsAt: null },
  save: async () => {},
});

test("credit adds only the confirmed absence once and resumes the original task at click time", async () => {
  const f = fixture(memoryStore());
  f.beforeStop(async () => f.at(noon + 3.5)); // ack arrives after its deadline
  const action = await returnedFromLock(f);
  assert.equal(action.startedAt, (noon + 3.5) * 60_000);
  assert.equal(f.focus.snapshot().review?.canCredit, true);
  f.at(noon + 25); // The user decides five minutes after returning.
  const first = f.focus.execute(action);
  assert.equal(first, f.focus.execute(action));
  assert.equal(await f.focus.execute({ ...action, decision: "ignore" }), "busy");
  assert.equal(await first, "ok");
  assert.deepEqual(f.credits, [{ id: "original", date: "2026-11-20", duration: 16.5 * 60_000 }]);
  assert.equal(f.tracked(), "original");
  assert.equal(f.focus.snapshot().phase, "work");
  assert.equal(f.focus.snapshot().startedAt, (noon + 25) * 60_000);
  assert.equal(f.calls().starts, 1);
  assert.equal(f.refreshes(), 1);
  assert.equal(f.focus.snapshot().review, undefined);
  assert.equal(await f.focus.execute(action), "unavailable");
});

test("credit resumes the interrupted round, including credited time but not the decision gap", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-resume-round-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const f = fixture(await openFocusStore(file));
  f.at(noon - 10);
  await f.focus.execute({ kind: "start", id: "original" });
  const action = await returnedFromLock(f);
  assert.equal(f.focus.snapshot().phase, "idle");
  const resumed = fixture(await openFocusStore(file));
  resumed.at(noon + 25);
  assert.equal(await resumed.focus.execute(action), "ok");
  assert.equal(resumed.tracked(), "original");
  const round = resumed.focus.snapshot();
  assert.deepEqual(round, {
    phase: "work",
    startedAt: (noon - 5) * 60_000,
    endsAt: (noon + 20) * 60_000,
  });
  assert.equal(focusReadout(round, (noon + 25) * 60_000).advice, "建议休息");
  assert.equal(resumed.credits[0]?.duration, 17 * 60_000);
  assert.equal(await resumed.focus.execute(action), "unavailable");
  assert.equal(resumed.calls().starts, 1);
  assert.deepEqual(fixture(await openFocusStore(file)).focus.snapshot(), round);
});

test("a lost resume acknowledgement uses tracker confirmation without restarting or recrediting", async () => {
  const f = fixture(memoryStore());
  f.at(noon - 2);
  await f.focus.execute({ kind: "start", id: "original" });
  const action = await returnedFromLock(f);
  let attempts = 0;
  f.beforeStart(() => {
    attempts++;
    f.setExternalTask("original"); // SP applied the command but its reply was lost.
    throw new TaskApiError("timeout", true);
  });
  assert.equal(await f.focus.execute(action), "ok");
  assert.equal(f.focus.snapshot().startedAt, (noon - 2) * 60_000);
  assert.equal(f.focus.snapshot().phase, "work");
  assert.equal(attempts, 1);
  assert.equal(f.credits.length, 1);
});

test("a short relock without a task durably ignores the previous prompt", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-short-relock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const f = fixture(await openFocusStore(file));
  const stale = await returnedFromLock(f);
  f.lock();
  await f.focus.leave();
  f.unlock();
  await f.focus.returned();
  assert.equal(await f.focus.execute(stale), "unavailable");
  assert.equal((await openFocusStore(file)).initial.reviews, undefined);
  assert.deepEqual(f.credits, []);
});

test("restoring a legacy queue exposes only its latest review", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-old-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "focus.json");
  const old = { startedAt: 10, endedAt: 20, status: "pending" };
  const latest = { ...old, startedAt: 30, endedAt: 40 };
  await writeFile(file, JSON.stringify({ ...memoryStore().initial, reviews: [old, latest] }));
  const f = fixture(await openFocusStore(file));
  assert.deepEqual(f.focus.snapshot().review, latest);
  await f.focus.execute({ kind: "review", startedAt: 30 });
  assert.equal((await openFocusStore(file)).initial.reviews, undefined);
});

test("confirmed credit is final even when resume is blocked or cannot be confirmed", async () => {
  for (const reason of ["other-task", "relocked", "timeout"]) {
    const f = fixture(memoryStore());
    const action = await returnedFromLock(f);
    if (reason === "other-task") f.setExternalTask("B");
    if (reason === "relocked") f.beforeStart(f.lock);
    if (reason === "timeout")
      f.beforeStart(() => {
        throw new TaskApiError("timeout", true);
      });
    assert.equal(await f.focus.execute(action), "credited-resume-unconfirmed");
    assert.equal(f.focus.snapshot().review, undefined);
    f.unlock();
    assert.equal(await f.focus.execute(action), "unavailable");
    assert.equal(f.credits.length, 1);
    assert.equal(f.tracked(), reason === "other-task" ? "B" : null);
  }
});

test("ignore and unsuitable intervals do not write time to SP", async () => {
  for (const variant of [
    "ignore",
    "baseline",
    "active",
    "midnight",
    "parent",
    "full-day",
  ] as const) {
    const f = fixture(memoryStore());
    if (variant === "parent") f.setBaseline(null);
    if (variant === "full-day") f.setBaseline(24 * 60 * 60_000);
    const action = await returnedFromLock(
      f,
      variant === "midnight" ? new Date(2026, 10, 20, 23, 50).getTime() / 60_000 : noon,
    );
    if (variant === "baseline") f.setBaseline(10_000);
    if (variant === "active") f.setExternalTask("original");
    if (variant !== "ignore")
      assert.equal(await f.focus.execute(action), "credit-conflict", variant);
    assert.equal(await f.focus.execute({ ...action, decision: "ignore" }), "ok");
    assert.deepEqual(f.credits, []);
    assert.equal(f.calls().starts, 0);
    assert.equal(f.focus.snapshot().review, undefined);
  }
});

test("a timed-out additive write stays non-retryable after process restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-credit-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const f = fixture(await openFocusStore(file));
  const action = await returnedFromLock(f);
  f.timeoutOnAdd();
  assert.equal(await f.focus.execute(action), "uncertain");
  assert.equal(f.credits.length, 1);
  const next = fixture(await openFocusStore(file));
  assert.equal(next.focus.snapshot().review?.status, "check-sp");
  assert.equal(next.focus.snapshot().review?.canCredit, undefined);
  assert.equal(await next.focus.execute(action), "credit-conflict");
  assert.equal(await next.focus.execute({ ...action, decision: "ignore" }), "ok");
  assert.deepEqual(next.credits, []);
});

test("failed cleanup after a successful write cannot expose the credit again on restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-credit-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const store = await openFocusStore(file);
  let failCleanup = false;
  const f = fixture({
    ...store,
    async save(snapshot) {
      if (failCleanup && !snapshot.reviews?.length) throw new Error("disk offline");
      await store.save(snapshot);
    },
  });
  const action = await returnedFromLock(f);
  failCleanup = true;
  assert.equal(await f.focus.execute(action), "save-failed");
  assert.equal(f.credits.length, 1);
  assert.equal(f.focus.snapshot().review, undefined);
  const next = fixture(await openFocusStore(file));
  assert.equal(next.focus.snapshot().review?.status, "check-sp");
  assert.equal(await next.focus.execute(action), "credit-conflict");
  assert.deepEqual(next.credits, []);
});

test("credit makes no upstream write if it cannot reserve the attempt on disk", async () => {
  let writable = true;
  const f = fixture({
    ...memoryStore(),
    async save() {
      if (!writable) throw new Error("disk offline");
    },
  });
  const action = await returnedFromLock(f);
  writable = false;
  assert.equal(await f.focus.execute(action), "save-failed");
  assert.deepEqual(f.credits, []);
});

test("a save failure reports the persistence problem without replaying the SP action", async () => {
  const f = fixture({
    initial: { phase: "idle", startedAt: null, endsAt: null },
    async save() {
      throw new Error();
    },
  });
  assert.equal(await f.focus.execute({ kind: "start", id: "A" }), "save-failed");
  assert.equal(f.focus.snapshot().phase, "work");
  assert.deepEqual(f.calls(), { starts: 1, stops: 0, done: 0 });
});

async function waiting(f: ReturnType<typeof fixture>, minute = noon) {
  f.at(minute - 15);
  await f.focus.execute({ kind: "start", id: "A" });
  const round = f.focus.snapshot();
  f.at(minute);
  await complete(f, "other");
  assert.deepEqual(f.focus.snapshot(), round);
  const undo = await complete(f, "A");
  assert.deepEqual(f.focus.snapshot(), { ...round, waitingSince: minute * 60_000 });
  return { round, undo };
}

test("a short gap goes once to the next confirmed start, not the completed task", async () => {
  const f = fixture();
  const { round } = await waiting(f);
  f.at(noon + 0.25);
  await f.focus.observeTracker(async () => null);
  f.at(noon + 59 / 60);
  f.beforeStart(() => f.at(noon + 1.1)); // Readback after the deadline must not lose the tap.
  const start = f.focus.execute({ kind: "start", id: "B" });
  assert.equal(f.focus.execute({ kind: "start", id: "B" }), start);
  assert.equal(await start, "ok");
  await f.fireGrace();
  assert.deepEqual(f.credits, [{ id: "B", date: "2026-11-20", duration: 59_000 }]);
  assert.equal(f.refreshes(), 1);
  assert.deepEqual(f.focus.snapshot(), round);
  assert.equal(f.tracked(), "B");
  assert.equal(f.calls().stops, 0);
});

test("undo does not resume; an explicit restart can credit the same task even if the POST times out", async () => {
  const f = fixture();
  const { round, undo } = await waiting(f);
  f.at(noon + 0.1);
  assert.equal(await f.focus.execute(undo), "ok");
  assert.equal(f.tracked(), null);
  f.timeoutOnAdd();
  assert.equal(await f.focus.execute({ kind: "start", id: "A" }), "ok");
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
  assert.deepEqual(f.focus.snapshot(), round);
  assert.deepEqual(f.credits, [{ id: "A", date: "2026-11-20", duration: 6_000 }]);
});

test("a confirmed minute without work backdates the break and never stops SP", async () => {
  const f = fixture();
  await waiting(f);
  f.at(noon + 0.99);
  await f.fireGrace();
  assert.equal(f.focus.snapshot().phase, "work");
  f.at(noon + 1);
  await f.fireGrace();
  assert.deepEqual(f.focus.snapshot(), {
    phase: "break",
    startedAt: noon * 60_000,
    endsAt: (noon + 5) * 60_000,
  });
  assert.equal(f.calls().stops, 0);
  f.at(noon + 3);
  await f.focus.execute({ kind: "start", id: "B" });
  assert.equal(f.focus.snapshot().startedAt, (noon + 3) * 60_000);
  assert.deepEqual(f.credits, []);
});

test("manual rest ends a gap immediately and cancels its deadline", async () => {
  const f = fixture();
  await waiting(f);
  f.at(noon + 0.25);
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  assert.equal(f.focus.snapshot().phase, "break");
  assert.equal(f.focus.snapshot().startedAt, (noon + 0.25) * 60_000);
  f.at(noon + 0.5);
  await f.focus.execute({ kind: "start", id: "B" });
  f.at(noon + 1);
  await f.fireGrace();
  assert.equal(f.focus.snapshot().startedAt, (noon + 0.5) * 60_000);
  assert.deepEqual(f.credits, []);
});

test("desktop starts keep a short round or start a new one at expiry without any SP writes", async () => {
  for (const delay of [0.5, 1]) {
    const f = fixture();
    const { round } = await waiting(f);
    f.at(noon + delay);
    f.setExternalTask("remote");
    if (delay < 1) await f.focus.observeTracker(async () => ({ id: "remote", title: "Remote" }));
    else await f.fireGrace();
    assert.equal(f.focus.snapshot().phase, "work");
    assert.equal(
      f.focus.snapshot().startedAt,
      delay < 1 ? round.startedAt : (noon + delay) * 60_000,
    );
    assert.deepEqual(f.credits, []);
    assert.deepEqual(f.calls(), { starts: 1, stops: 0, done: 2 });
  }
});

test("an expired gap cannot be credited even before the delayed check runs", async () => {
  const f = fixture();
  await waiting(f);
  f.at(noon + 1);
  await f.focus.execute({ kind: "start", id: "B" });
  assert.equal(f.focus.snapshot().startedAt, (noon + 1) * 60_000);
  assert.deepEqual(f.credits, []);
});

test("lock, restart and midnight each disallow automatic gap credit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-gap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  for (const edge of ["lock", "restart", "midnight"]) {
    const at = edge === "midnight" ? noon + 720 - 0.25 : noon;
    let f = fixture(edge === "restart" ? await openFocusStore(file) : undefined);
    await waiting(f, at);
    if (edge === "lock") {
      f.lock();
      await f.focus.leave();
      f.unlock();
      await f.focus.returned();
    } else if (edge === "restart") {
      f = fixture(await openFocusStore(file));
      assert.equal(f.focus.snapshot().waitingSince, at * 60_000);
    }
    f.at(at + 0.5);
    assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
    assert.deepEqual(f.credits, []);
    assert.equal(f.focus.snapshot().waitingSince, undefined);
  }
});

test("the target is advisory and only an explicit pause stops active tracking", async () => {
  const f = fixture();
  assert.equal(await f.focus.execute({ kind: "start", id: "A" }), "ok");
  const before = f.focus.snapshot();
  f.at(10);
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
  f.at(27);
  assert.deepEqual(f.focus.snapshot(), before);
  assert.equal(f.tracked(), "B");
  assert.equal(f.calls().stops, 0);
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  assert.deepEqual(f.focus.snapshot(), {
    phase: "break",
    startedAt: 27 * 60_000,
    endsAt: 32 * 60_000,
  });
  assert.deepEqual(f.worklog, [
    ["A", 600_000],
    ["B", 17 * 60_000],
  ]);
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  f.at(34);
  assert.equal(f.focus.snapshot().phase, "break");
  assert.equal(f.tracked(), null);
  assert.deepEqual(f.calls(), { starts: 2, stops: 1, done: 0 });
  assert.equal(await f.focus.execute({ kind: "start", id: "A" }), "ok");
  assert.equal(f.tracked(), "A");
  assert.deepEqual(f.focus.snapshot(), {
    phase: "work",
    startedAt: 34 * 60_000,
    endsAt: 59 * 60_000,
  });
});

test("switching tasks after the target keeps the same focus round and does not stop", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.at(40);
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
  assert.equal(f.focus.snapshot().endsAt, 25 * 60_000);
  assert.equal(f.tracked(), "B");
  assert.equal(f.calls().stops, 0);
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  assert.equal(f.focus.snapshot().phase, "break");
});

test("an unconfirmed pause does not claim a break or replay the stop", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.loseReadbackOnStop();
  assert.equal(await f.focus.execute({ kind: "pause" }), "refresh-failed");
  assert.equal(f.focus.snapshot().phase, "uncertain");
  f.at(30);
  assert.equal(f.calls().stops, 1);
  assert.equal(fixture().focus.snapshot().phase, "idle");
});

test("the same break action works for a task started directly in SP", async () => {
  const f = fixture();
  f.setExternalTask("outside-today");
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  assert.equal(f.focus.snapshot().phase, "break");
  assert.equal(f.tracked(), null);
  assert.equal(f.calls().stops, 1);
});

test("duplicates coalesce, competing actions wait for another tap, and absent tasks are rejected", async () => {
  const f = fixture();
  const start = f.focus.execute({ kind: "start", id: "A" });
  assert.equal(f.focus.execute({ kind: "start", id: "A" }), start);
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "busy");
  assert.equal(await start, "ok");
  assert.equal(await f.focus.execute({ kind: "start", id: "missing" }), "unavailable");
  f.failReadback();
  assert.equal(await f.focus.execute({ kind: "done", id: "A" }), "refresh-failed");
  f.lock();
  assert.equal(await f.focus.execute({ kind: "pause" }), "locked");
  assert.deepEqual(f.calls(), { starts: 1, stops: 0, done: 1 });
});
