import assert from "node:assert/strict";
import { test } from "node:test";
import { focusReadout, type CurrentTask } from "@mira-panel/shared";
import { TaskApiError } from "./data/superProductivity.ts";
import { createFocus } from "./focus.ts";

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultFocusFile, openFocusStore } from "./focusStore.ts";

function fixture(store?: Awaited<ReturnType<typeof openFocusStore>>) {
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
  const log = () => {
    if (current) worklog.push([current.id, now - began]);
  };
  const focus = createFocus({
    store,
    api: {
      async start(id) {
        starts++;
        log();
        began = now;
        current = { id, title: id };
      },
      async stop() {
        stops++;
        log();
        current = null;
        if (loseReadbackOnStop) offline = true;
      },
      async done() {
        done++;
      },
    },
    async readCurrent() {
      if (offline) throw new TaskApiError("offline");
      return current;
    },
    async refreshList() {
      return readback;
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

test("an active desktop task starts a local clock once, without restarting the SP timer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-adopt-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = defaultFocusFile(dir);
  const first = fixture(await openFocusStore(file));
  first.at(10);
  const tracker = async () => ({ id: "sp-task", title: "Already tracking" });
  await first.focus.adoptActiveRound(tracker);
  const start = first.focus.snapshot();
  assert.deepEqual(start, { phase: "work", startedAt: 10 * 60_000, endsAt: 35 * 60_000 });
  first.at(15);
  await first.focus.adoptActiveRound(tracker);
  assert.deepEqual(first.focus.snapshot(), start);
  assert.deepEqual(first.calls(), { starts: 0, stops: 0, done: 0 });
  const restarted = fixture(await openFocusStore(file));
  restarted.at(15);
  await restarted.focus.adoptActiveRound(tracker);
  assert.equal(focusReadout(restarted.focus.snapshot(), 15 * 60_000).elapsed, 5);
  assert.deepEqual(restarted.calls(), { starts: 0, stops: 0, done: 0 });
});

test("a tracker observation cannot start a round while locked or after a conflicting pause", async () => {
  const f = fixture();
  f.lock();
  let reads = 0;
  await f.focus.adoptActiveRound(async () => {
    reads++;
    return null;
  });
  assert.equal(reads, 0);
  f.unlock();
  let report!: (task: CurrentTask) => void;
  const adoption = f.focus.adoptActiveRound(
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
  await Promise.all([f.focus.leave(), f.focus.leave()]);
  assert.equal(f.focus.snapshot().phase, "idle");
  assert.equal(f.tracked(), null);
  assert.deepEqual(f.worklog, [["A", 12 * 60_000]]);
  assert.equal(f.calls().stops, 1);
  const review = { status: "pending", taskTitle: "A", startedAt: 12 * 60_000, endedAt: null };
  assert.deepEqual(f.focus.snapshot().review, review);
  assert.equal(await f.focus.execute({ kind: "review", startedAt: review.startedAt }), "locked");

  const next = fixture(await openFocusStore(file));
  next.lock();
  await next.focus.leave(); // a restored open interval never replays the stop
  next.at(30);
  next.unlock();
  await next.focus.returned();
  assert.deepEqual(next.focus.snapshot().review, { ...review, endedAt: 30 * 60_000 });
  const reopened = fixture(await openFocusStore(file));
  assert.deepEqual(reopened.focus.snapshot(), next.focus.snapshot());
  assert.deepEqual(next.calls(), { starts: 0, stops: 0, done: 0 });
  assert.equal(await next.focus.execute({ kind: "review", startedAt: 1 }), "unavailable");
  assert.equal(await next.focus.execute({ kind: "review", startedAt: review.startedAt }), "ok");
  assert.equal((await openFocusStore(file)).initial.reviews, undefined);
  assert.deepEqual(next.calls(), { starts: 0, stops: 0, done: 0 });
});

test("consecutive absences stay separate until each has been reviewed", async () => {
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
    f.at(minute + 15);
    f.unlock();
    await f.focus.returned();
  }
  assert.equal(f.focus.snapshot().review?.taskTitle, "A");
  assert.equal(await f.focus.execute({ kind: "review", startedAt: 10 * 60_000 }), "ok");
  assert.deepEqual(f.focus.snapshot().review, {
    startedAt: 40 * 60_000,
    endedAt: 55 * 60_000,
    status: "pending",
    taskTitle: "B",
  });
  assert.deepEqual(f.calls(), { starts: 2, stops: 2, done: 0 });
});

test("away without an active task does not stop SP or create a review", async () => {
  const f = fixture();
  f.lock();
  await f.focus.leave();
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
  assert.equal(f.focus.snapshot().review?.status, "check-sp");
  assert.equal(f.calls().stops, 0);
  assert.equal(f.tracked(), "A");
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

test("the target is advisory and only an explicit pause ends tracking and starts a break", async () => {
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
