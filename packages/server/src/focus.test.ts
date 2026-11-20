import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import type { CurrentTask } from "@mira-panel/shared";
import { TaskApiError } from "./data/superProductivity.ts";
import { createFocus } from "./focus.ts";

function fixture() {
  const worklog: [string, number][] = [];
  const timers = new Map<() => void, number>();
  let now = 0;
  let began = 0;
  let current: CurrentTask | null = null;
  let locked = false;
  let offline = false;
  let starts = 0;
  let stops = 0;
  let done = 0;
  let readback = true;
  const log = () => {
    if (current) worklog.push([current.id, now - began]);
  };
  const focus = createFocus({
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
    schedule(fn, delay) {
      timers.set(fn, now + delay);
      return () => {
        timers.delete(fn);
      };
    },
  });
  return {
    focus,
    worklog,
    lock: () => {
      locked = true;
    },
    disconnect: () => {
      offline = true;
    },
    external: (id: string) => {
      current = { id, title: id };
    },
    failReadback: () => {
      readback = false;
    },
    calls: () => ({ starts, stops, done }),
    async at(minute: number) {
      now = minute * 60_000;
      for (const [fn, due] of timers)
        if (due <= now) {
          timers.delete(fn);
          fn();
        }
      await setImmediate();
    },
  };
}

test("switching tasks preserves the deadline; expiry adds no work in the break", async () => {
  const f = fixture();
  assert.equal(await f.focus.execute({ kind: "start", id: "A" }), "ok");
  const before = f.focus.snapshot();
  await f.at(10);
  assert.equal(await f.focus.execute({ kind: "start", id: "B" }), "ok");
  assert.deepEqual(f.focus.snapshot(), before);
  f.lock();
  await f.at(25);
  assert.equal(f.focus.snapshot().phase, "break");
  assert.deepEqual(f.worklog, [
    ["A", 600_000],
    ["B", 900_000],
  ]);
  await f.at(30);
  assert.equal(f.focus.snapshot().phase, "idle");
  assert.deepEqual(f.calls(), { starts: 2, stops: 1, done: 0 });
});

test("expiry does not stop a different task selected directly in SP", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.external("external");
  await f.at(25);
  assert.equal(f.focus.snapshot().phase, "break");
  assert.equal(f.calls().stops, 0);
});

test("loss of the tunnel at expiry leaves the result unknown and does not replay a stop", async () => {
  const f = fixture();
  await f.focus.execute({ kind: "start", id: "A" });
  f.disconnect();
  await f.at(25);
  assert.equal(f.focus.snapshot().phase, "uncertain");
  await f.at(30);
  assert.equal(f.calls().stops, 0);
  assert.equal(fixture().focus.snapshot().phase, "idle");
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
  assert.equal(await f.focus.execute({ kind: "stop" }), "locked");
  assert.deepEqual(f.calls(), { starts: 1, stops: 0, done: 1 });
});
