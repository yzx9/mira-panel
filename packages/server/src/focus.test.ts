import assert from "node:assert/strict";
import { test } from "node:test";
import type { CurrentTask } from "@mira-panel/shared";
import { TaskApiError } from "./data/superProductivity.ts";
import { createFocus } from "./focus.ts";

function fixture() {
  const worklog: [string, number][] = [];
  let now = 0;
  let began = 0;
  let current: CurrentTask | null = null;
  let locked = false;
  let loseReadbackOnStop = false;
  let offline = false;
  let available = true;
  let starts = 0;
  let stops = 0;
  let done = 0;
  let readback = true;
  const log = () => {
    if (current) worklog.push([current.id, now - began]);
  };
  const focus = createFocus({
    api: {
      async resumable() {
        return available;
      },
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
      return id !== "missing" && id !== "outside-today";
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
    loseReadbackOnStop: () => {
      loseReadbackOnStop = true;
    },
    setExternalTask(id: string) {
      current = { id, title: id };
    },
    archive: () => {
      available = false;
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
    resumeTask: { id: "B", title: "B" },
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
  assert.equal(await f.focus.execute({ kind: "resume" }), "ok");
  assert.equal(f.tracked(), "B");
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
  assert.equal(await f.focus.execute({ kind: "stop" }), "ok");
  assert.equal(f.focus.snapshot().phase, "idle");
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

test("Continue uses the actual paused task even when it is not listed in Today", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.setExternalTask("outside-today");
  assert.equal(await f.focus.execute({ kind: "pause" }), "ok");
  assert.equal(f.focus.snapshot().resumeTask?.id, "outside-today");
  assert.equal(await f.focus.execute({ kind: "resume" }), "ok");
  assert.equal(f.tracked(), "outside-today");
});

test("an unavailable paused task cannot be reopened and another task can start instead", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  await f.focus.execute({ kind: "pause" });
  f.archive();
  assert.equal(await f.focus.execute({ kind: "resume" }), "not-resumable");
  assert.equal(f.calls().starts, 1);
  assert.equal(f.focus.snapshot().phase, "break");
  assert.equal(f.focus.snapshot().resumeTask, undefined);
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
  assert.equal(f.tracked(), "B");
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
  assert.equal(await f.focus.execute({ kind: "resume" }), "locked");
  assert.equal(await f.focus.execute({ kind: "stop" }), "locked");
  assert.deepEqual(f.calls(), { starts: 1, stops: 0, done: 1 });
});
