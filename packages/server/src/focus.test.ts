import assert from "node:assert/strict";
import { test } from "node:test";
import type { CurrentTask } from "@mira-panel/shared";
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
