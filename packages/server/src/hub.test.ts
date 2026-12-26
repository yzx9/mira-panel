// Hub behaviour tests: fake connections and controllable fetchers, real
// timers with tiny intervals. These pin the subscription contract the panel
// now runs on — snapshot-on-subscribe, per-topic projections, zero upstream
// calls without subscribers, stale-on-error semantics and the write route's
// force-refresh path.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { ServerMsg, TodayTask } from "@mira-panel/shared";

import { createTaskApi, type TodayBody } from "./data/superProductivity.ts";

import {
  createHub,
  createPanelServices,
  payloadFor,
  type SourceDef,
  type SourceName,
} from "./hub.ts";
import { stateFor } from "./state.ts";

interface FakeConn {
  sent: ServerMsg[];
  send: (msg: ServerMsg) => void;
}

function fakeConn(): FakeConn {
  const sent: ServerMsg[] = [];
  return { sent, send: (msg: ServerMsg) => sent.push(msg) };
}

interface Counter {
  fetches: number;
}

type Bodies = Partial<Record<SourceName, () => unknown>>;

/** All five sources with controllable bodies; every fetch bumps the counter. */
function defs(counter: Counter, bodies: Bodies = {}, intervalMs = 15, lockedIntervalMs?: number) {
  const def = (name: SourceName): SourceDef<unknown> => ({
    intervalMs,
    lockedIntervalMs: lockedIntervalMs ?? intervalMs,
    fetch: async () => {
      counter.fetches += 1;
      const make = bodies[name];
      return make ? make() : {};
    },
    empty: () => null,
  });
  return {
    "glm-quota": def("glm-quota"),
    "glm-usage": def("glm-usage"),
    codex: def("codex"),
    today: def("today"),
    "today-stats": def("today-stats"),
    tracker: def("tracker"),
    focus: def("focus"),
    deepseek: def("deepseek"),
    tavily: def("tavily"),
  } satisfies Record<SourceName, SourceDef<unknown>>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(cond: () => boolean, ms = 1000, what = "condition"): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`waitFor timeout: ${what}`);
    await sleep(5);
  }
}

function subscribe(conn: FakeConn, hub: ReturnType<typeof createHub>, tab: string) {
  const handle = hub.attach(conn.send);
  handle.message(JSON.stringify({ type: "subscribe", tab }));
  return handle;
}

/** A controllable LockView: set() flips the state and fires the listeners,
 *  exactly like the real lease module's transitions. */
function fakeLock(initial = false) {
  let locked = initial;
  const cbs = new Set<(v: boolean) => void>();
  return {
    isLocked: () => locked,
    onChange(cb: (v: boolean) => void) {
      cbs.add(cb);
      return () => cbs.delete(cb);
    },
    set(v: boolean) {
      locked = v;
      for (const cb of cbs) cb(v);
    },
  };
}

const updatesOf = (conn: FakeConn) =>
  conn.sent.filter((m): m is Extract<ServerMsg, { type: "update" }> => m.type === "update");

test("subscribe answers hello, then pushes the declared topics only", async () => {
  const counter: Counter = { fetches: 0 };
  const hub = createHub(
    "b1",
    defs(counter, {
      "glm-quota": () => ({
        level: "MAX",
        fiveHour: { pct: 7, remainPct: 93, bar: 7, resetMs: 1234 },
        weekly: { pct: 40, remainPct: 60, bar: 40, resetMs: null },
        mcp: null,
      }),
      codex: () => ({
        planType: "plus",
        primary: { usedPct: 14, windowMins: 300, resetMs: 1793347633000 },
        secondary: { usedPct: 25, windowMins: 10080, resetMs: 1793778340000 },
        creditsBalance: "0",
        resetCredits: 1,
        api: null,
      }),
    }),
  );
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "clock");

  await waitFor(() => updatesOf(conn).length > 0, 1000, "first update");

  const hello = conn.sent.find((m) => m.type === "hello");
  assert.ok(hello && hello.type === "hello" && hello.build === "b1");

  // Clock declares the slim rail topics — never full data or the tracker.
  assert.deepEqual([...new Set(updatesOf(conn).map((m) => m.topic))].sort(), [
    "codex:rail",
    "glm:rail",
    "today:counts",
    "today:focus-rail",
  ]);

  // Rail payload is the slim slice: fiveHour mapped to {pct, resetMs}, no level.
  const rail = updatesOf(conn).find((m) => m.topic === "glm:rail");
  assert.ok(rail);
  assert.deepEqual(rail.data, {
    ok: true,
    stale: false,
    error: null,
    fetchedAt: "fetchedAt" in rail.data ? rail.data.fetchedAt : undefined,
    fiveHour: { pct: 7, resetMs: 1234 },
  });
  assert.ok(("fetchedAt" in rail.data ? rail.data.fetchedAt : undefined) !== "—");

  // The codex rail slice carries the weekly window only — no plan, credits
  // or 5-hour fields ride along to the other tabs.
  const codexRail = updatesOf(conn).find((m) => m.topic === "codex:rail");
  assert.ok(codexRail);
  assert.deepEqual(codexRail.data, {
    ok: true,
    stale: false,
    error: null,
    fetchedAt: "fetchedAt" in codexRail.data ? codexRail.data.fetchedAt : undefined,
    secondary: { usedPct: 25, windowMins: 10080, resetMs: 1793778340000 },
  });

  // The usage endpoints never ran — clock does not declare them.
  handle.close();
});

test("resubscribing replaces topics without postponing a shared source's tick", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  let quotaReads = 0;
  let usageReads = 0;
  const hub = createHub(
    "b1",
    defs(
      { fetches: 0 },
      {
        "glm-quota": () => ({ fiveHour: { pct: ++quotaReads } }),
        "glm-usage": () => {
          usageReads++;
          return null;
        },
      },
      100,
    ),
  );
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "glm");
  t.after(handle.close);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal("subscriptionId" in conn.sent[0]!, false);
  t.mock.timers.tick(50);
  handle.message('{"type":"subscribe","tab":"glm","subscriptionId":0}');
  assert.equal(conn.sent.findLast((m) => m.type === "hello")?.subscriptionId, 0);
  t.mock.timers.tick(40);
  conn.sent.length = 0;
  handle.message('{"type":"subscribe","tab":"clock","subscriptionId":1}');
  assert.deepEqual(conn.sent[0], {
    type: "hello",
    build: "b1",
    now: Date.now(),
    locked: false,
    subscriptionId: 1,
  });
  const clockTopics = ["codex:rail", "glm:rail", "today:counts", "today:focus-rail"];
  assert.deepEqual(
    updatesOf(conn)
      .map((m) => m.topic)
      .sort(),
    clockTopics,
  );
  assert.equal(quotaReads, 1, "switching projection serves the cache");
  conn.sent.length = 0;
  t.mock.timers.tick(10);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(quotaReads, 2, "the original deadline survives both subscribes");
  assert.equal(usageReads, 1, "the removed source stops polling");
  assert.deepEqual(
    updatesOf(conn)
      .map((m) => m.topic)
      .sort(),
    clockTopics,
  );
});

test("a retained timer respects a resubscribe's recent cache fill", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  let reads = 0;
  const made = defs({ fetches: 0 }, { today: () => ({ count: ++reads }) }, 20, 100);
  made.today.floorMs = 50;
  const hub = createHub("b1", made, fakeLock(true));
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "clock");
  t.after(handle.close);
  await hub.get("today");
  t.mock.timers.tick(75);
  handle.message('{"type":"subscribe","tab":"today","subscriptionId":2}');
  await hub.get("today");
  assert.equal(reads, 2, "past the floor a resubscribe reads again");
  t.mock.timers.tick(25);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reads, 2, "the old deadline must not bypass the floor");
  assert.ok(!updatesOf(conn).some((m) => m.topic === "today:full"));
});

test("a refresh finishing after a tab switch acks the old request, not the new one", async (t) => {
  let release!: (value: unknown) => void;
  const slowTracker = new Promise((resolve) => {
    release = resolve;
  });
  const hub = createHub("b1", defs({ fetches: 0 }, { tracker: () => slowTracker }, 60_000));
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "today");
  t.after(handle.close);
  handle.message('{"type":"refresh","requestId":0}');
  handle.message('{"type":"subscribe","tab":"clock","subscriptionId":1}');
  conn.sent.length = 0;
  handle.message('{"type":"refresh","requestId":1}');
  const acks = () => conn.sent.filter((m) => m.type === "ack");
  await waitFor(() => acks().length === 1);
  assert.deepEqual(acks(), [{ type: "ack", requestId: 1 }]);
  release({ id: "old", title: "Only on Today" });
  await waitFor(() => acks().length === 2);
  assert.deepEqual(acks()[1], { type: "ack", requestId: 0 });
  assert.ok(!updatesOf(conn).some((m) => m.topic === "today:tracker"));
  handle.message('{"type":"refresh"}');
  await waitFor(() => acks().length === 3);
  assert.deepEqual(acks()[2], { type: "ack" });
});

test("Today history stays private and its first failure observes the floor", async (t) => {
  const lock = fakeLock(true);
  let reads = 0;
  const workday = { completed: 3, loggedMs: 60_000, validUntil: Date.now() + 60_000 };
  const plan = {
    scheduled: 4,
    estimate: { remainingMs: 30_000, unestimated: 1 },
    validUntil: workday.validUntil,
  };
  const hub = createHub(
    "b1",
    defs(
      { fetches: 0 },
      {
        today: () => ({ count: 1, rows: [], plan }),
        "today-stats": () => {
          if (++reads === 1) throw new Error("History unavailable");
          return workday;
        },
      },
      60_000,
    ),
    lock,
  );
  const rail = fakeConn();
  t.after(subscribe(rail, hub, "clock").close);
  const today = fakeConn();
  const handle = subscribe(today, hub, "today");
  t.after(handle.close);
  assert.equal((await stateFor(hub, "clock", "b1", lock.isLocked)).todayStats, null);
  assert.equal((await stateFor(hub, "today", "b1", lock.isLocked)).todayStats, null);
  assert.equal(reads, 0);
  lock.set(false);
  const failed = await stateFor(hub, "today", "b1", lock.isLocked);
  assert.equal(failed.todayStats?.stale, true);
  assert.equal(failed.todayStats?.stats, null);
  assert.deepEqual(failed.today.plan, plan);
  handle.message('{"type":"refresh"}');
  await waitFor(() => today.sent.some((msg) => msg.type === "ack"));
  assert.equal(reads, 1);
  await hub.forceRefresh("today-stats");
  assert.deepEqual((await stateFor(hub, "today", "b1", lock.isLocked)).todayStats?.stats, workday);
  const publicState = await stateFor(hub, "clock", "b1", lock.isLocked);
  assert.equal(publicState.todayStats, null);
  assert.equal(publicState.today.plan, null);
  assert.ok(updatesOf(rail).every((msg) => msg.topic !== "today:stats" && !("plan" in msg.data)));
  assert.ok(updatesOf(today).some((msg) => msg.topic === "today:stats"));
  lock.set(true);
  today.sent.length = 0;
  handle.message('{"type":"refresh"}');
  await waitFor(() => today.sent.some((msg) => msg.type === "ack"));
  assert.equal(reads, 2);
  assert.ok(updatesOf(today).every((msg) => msg.topic !== "today:stats"));
});

test("the first focus read after boot picks up a live SP task without a task write", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-focus-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let reads = 0;
  const noWrites = async () => {
    assert.fail("Reading focus must not write to Super Productivity");
  };
  const { hub } = await createPanelServices("test", fakeLock(false), {
    focusFile: join(dir, "focus.json"),
    api: {
      list: async () => ({ count: 0, rows: [] }),
      stats: async () => assert.fail("Focus does not request task history"),
      async current() {
        reads++;
        return { id: "external", title: "SP task" };
      },
      start: noWrites,
      stop: noWrites,
      done: noWrites,
      undoDone: noWrites,
      updateSchedule: noWrites,
      daySpent: noWrites,
      addTime: noWrites,
    },
  });
  const result = payloadFor("today:focus-rail", await hub.get("focus"));
  assert.equal(result.phase, "work");
  assert.ok(result.startedAt !== null);
  assert.equal(reads, 1);
  assert.deepEqual(payloadFor("today:focus", await hub.forceRefresh("focus")), result);
  assert.equal(reads, 1);
});

test("a tracker poll starts focus as soon as a remote task appears between focus ticks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-tracker-focus-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let reads = 0;
  const { hub } = await createPanelServices("test", fakeLock(), {
    focusFile: join(dir, "focus.json"),
    api: {
      ...createTaskApi(async () =>
        assert.fail("Observing a tracker must not call another endpoint"),
      ),
      current: async () => (++reads === 1 ? null : { id: "remote", title: "Remote task" }),
    },
  });
  assert.equal(payloadFor("today:focus", await hub.get("focus")).phase, "idle");
  t.mock.timers.tick(15_000);
  assert.equal(payloadFor("today:tracker", await hub.get("tracker")).current?.id, "remote");
  const round = payloadFor("today:focus", await hub.get("focus"));
  assert.equal(round.phase, "work");
  assert.equal(round.startedAt, start + 15_000);
  t.mock.timers.tick(15_000);
  await hub.get("tracker");
  assert.deepEqual(payloadFor("today:focus", await hub.get("focus")), round);
  assert.equal(reads, 3);
});

test("rail-only reads notice a desktop stop; stale or failed tracker reads cannot start a break", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-gap-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  let offline = false;
  let running = true;
  const { hub } = await createPanelServices("test", fakeLock(), {
    focusFile: join(dir, "focus.json"),
    api: {
      ...createTaskApi(async () => assert.fail("Unexpected SP write")),
      async current() {
        if (offline) throw new Error("offline");
        return running ? { id: "desktop", title: "Desktop" } : null;
      },
    },
  });
  const rail = async () => payloadFor("today:focus-rail", await hub.get("focus"));
  const work = await rail();
  assert.equal(work.phase, "work");
  running = false;
  offline = true;
  t.mock.timers.tick(60_000);
  assert.deepEqual(await rail(), work);
  offline = false;
  t.mock.timers.tick(60_000);
  const waiting = { ...work, waitingSince: start + 120_000 };
  assert.deepEqual(await rail(), waiting);
  assert.deepEqual(payloadFor("today:focus", await hub.get("focus")), waiting);
  offline = true;
  t.mock.timers.tick(60_000);
  assert.deepEqual(await rail(), waiting);
  offline = false;
  t.mock.timers.tick(60_000);
  assert.deepEqual(await rail(), {
    phase: "break",
    startedAt: waiting.waitingSince,
    endsAt: waiting.waitingSince + 300_000,
  });
});

const timedTask: TodayTask = {
  id: "task",
  title: "Scheduled task",
  depth: 0,
  scheduledAt: 1_800_000_000_000,
  when: "11:00",
  effort: "0m/—",
  projectName: "Project",
  meta: "#Tag @18:00",
};
const timedToday: TodayBody = { count: 1, rows: [timedTask], todayStr: "2027-01-15" };

test("completion drains a pending history read without waiting for or depending on stats", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-stats-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let finishFirstRead!: () => void;
  const firstRead = new Promise<void>((resolve) => {
    finishFirstRead = resolve;
  });
  let statsReads = 0;
  let done = false;
  const noOtherWrites = async () => assert.fail("Unexpected task action");
  const { hub, focus } = await createPanelServices("test", fakeLock(false), {
    focusFile: join(dir, "focus.json"),
    api: {
      list: async () => (done ? { count: 0, rows: [] } : timedToday),
      async stats() {
        if (++statsReads > 1) throw new Error("History unavailable");
        await firstRead;
        return { completed: 0, loggedMs: 0, validUntil: Date.now() + 60_000 };
      },
      current: async () => null,
      start: noOtherWrites,
      stop: noOtherWrites,
      done: async () => {
        done = true;
        return null;
      },
      undoDone: noOtherWrites,
      updateSchedule: noOtherWrites,
      daySpent: noOtherWrites,
      addTime: noOtherWrites,
    },
  });
  const pending = hub.get("today-stats");
  try {
    assert.equal(await focus.execute({ kind: "done", id: timedTask.id }), "ok");
    assert.equal(statsReads, 1, "the pre-write history request must finish first");
  } finally {
    finishFirstRead();
  }
  await pending;
  await waitFor(() => hub.peek("today-stats")?.stale === true);
  assert.equal(statsReads, 2);
  assert.equal(payloadFor("today:stats", await hub.get("today-stats")).stats?.completed, 0);
});

test("completion and undo read back the active task, Today and workday stats without other writes", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "mira-undo-hub-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const task = { id: "one", title: "Example", isDone: false, doneOn: 0, timeSpent: 1000 };
  const calls: string[] = [];
  const writes: unknown[] = [];
  const api = createTaskApi(
    async (key) =>
      key === "SUPER_PRODUCTIVITY_API"
        ? "https://sp.invalid"
        : key === "SUPER_PRODUCTIVITY_TOKEN"
          ? "fixture"
          : null,
    async (url, { method, body }) => {
      const route = `${method} ${url.pathname}${url.search}`;
      calls.push(route);
      let data: unknown;
      switch (route) {
        case "GET /tasks?source=all&includeDone=true":
        case "GET /tasks?tagId=TODAY&includeDone=true":
          data = [task];
          break;
        case "GET /tasks/one?source=active":
          data = task;
          break;
        case "PATCH /tasks/one": {
          const changes = JSON.parse(body!);
          writes.push(changes);
          task.isDone = changes.isDone;
          if (task.isDone) task.doneOn = Date.now();
          data = { task };
          break;
        }
        case "GET /task-control/current":
          data = null;
          break;
        case "GET /tags":
        case "GET /projects":
          data = [];
          break;
        case "GET /status":
          data = {};
          break;
        default:
          return assert.fail(`Unexpected SP route: ${route}`);
      }
      return Response.json({ ok: true, data });
    },
  );
  const { focus, hub } = await createPanelServices("test", fakeLock(), {
    api,
    focusFile: join(dir, "focus.json"),
  });
  const completedCount = () => {
    const state = hub.peek("today-stats");
    return state && payloadFor("today:stats", state).stats?.completed;
  };
  const result = await focus.execute({ kind: "done", id: task.id });
  assert.ok(typeof result === "object" && result.result === "ok");
  await waitFor(() => completedCount() === 1);
  assert.ok(!JSON.stringify(hub.dump()).includes(result.undoToken));
  const start = calls.length;
  assert.equal(
    await focus.execute({ kind: "undo-done", id: task.id, undoToken: result.undoToken }),
    "ok",
  );
  await waitFor(() => completedCount() === 0);
  assert.deepEqual(calls.slice(start, start + 3), [
    "GET /tasks/one?source=active",
    "PATCH /tasks/one",
    "GET /tasks/one?source=active",
  ]);
  assert.ok(calls.slice(start + 3).includes("GET /tasks?tagId=TODAY&includeDone=true"));
  assert.deepEqual(writes, [{ isDone: true }, { isDone: false }]);
  assert.equal(payloadFor("today:full", await hub.get("today")).rows?.[0]?.id, task.id);
});

test("an acknowledged schedule supersedes a pending poll without another fetch", async (t) => {
  let release!: (body: TodayBody) => void;
  const slow = new Promise<TodayBody>((resolve) => {
    release = resolve;
  });
  let reads = 0;
  const hub = createHub(
    "b1",
    defs(
      { fetches: 0 },
      {
        today: () => (++reads === 2 ? slow : timedToday),
      },
      60_000,
    ),
  );
  const initial = await hub.get("today");
  const clients = [fakeConn(), fakeConn()];
  for (const conn of clients) t.after(subscribe(conn, hub, "today").close);
  const rail = fakeConn();
  t.after(subscribe(rail, hub, "clock").close);

  const inflight = hub.forceRefresh("today");
  const scheduledAt = timedTask.scheduledAt!;
  const target = scheduledAt + 15 * 60_000;
  hub.applySchedule({ kind: "snooze", id: "task", scheduledAt }, timedToday.todayStr!, {
    scheduledAt: target,
    when: "11:15",
  });
  const today = payloadFor("today:full", await hub.get("today"));
  assert.equal(today.fetchedAt, initial.fetchedAt);
  assert.equal(today.rows?.[0]?.scheduledAt, target);
  assert.equal(today.rows?.[0]?.reminderSuppressed, "until-due");
  assert.equal("todayStr" in today, false);
  for (const conn of clients) {
    assert.deepEqual(updatesOf(conn).findLast((m) => m.topic === "today:full")?.data, today);
  }
  assert.equal(JSON.stringify(updatesOf(rail)).includes("Project"), false);

  release(timedToday);
  await inflight;
  assert.deepEqual(payloadFor("today:full", await hub.get("today")), today);
  for (const conn of clients) {
    assert.deepEqual(updatesOf(conn).findLast((m) => m.topic === "today:full")?.data, today);
  }
  assert.equal(reads, 2);
});

test("observed tracking consumes that reminder through pause and refresh, not a later occurrence", async () => {
  let current = { id: timedTask.id, title: timedTask.title } as {
    id: string;
    title: string;
  } | null;
  let body = timedToday;
  const hub = createHub("b1", defs({ fetches: 0 }, { today: () => body, tracker: () => current }));
  const visible = async () => payloadFor("today:full", await hub.get("today")).rows?.[0];
  assert.equal((await visible())?.reminderSuppressed, undefined);
  await hub.get("tracker");
  assert.equal((await visible())?.reminderSuppressed, "started");
  current = null;
  await hub.forceRefresh("tracker");
  await hub.forceRefresh("today");
  assert.equal((await visible())?.reminderSuppressed, "started");
  body = { ...timedToday, rows: [{ ...timedTask, scheduledAt: timedTask.scheduledAt! + 60_000 }] };
  await hub.forceRefresh("today");
  assert.equal((await visible())?.reminderSuppressed, undefined);
});

test("a warm provider detail stays out of the clock bootstrap and locked replays", async (t) => {
  const lock = fakeLock(false);
  const balance = { available: true, currency: "CNY", total: 10, granted: 0, toppedUp: 10 };
  const hub = createHub(
    "b1",
    defs({ fetches: 0 }, { deepseek: () => ({ balance }) }, 60_000),
    lock,
  );
  assert.deepEqual((await stateFor(hub, "glm", "b1", lock.isLocked)).deepseek.balance, balance);
  lock.set(true);
  assert.equal((await stateFor(hub, "clock", "b1", lock.isLocked)).deepseek.balance, null);
  const conn = fakeConn();
  t.after(subscribe(conn, hub, "glm").close);
  await hub.forceRefresh("deepseek");
  assert.ok(updatesOf(conn).some((msg) => msg.topic === "today:counts"));
  assert.ok(
    !updatesOf(conn).some((msg) =>
      ["deepseek", "tavily", "glm:usage", "glm:quota", "codex:full"].includes(msg.topic),
    ),
  );
});

test("locked clock receives the live timer but never the review; only unlocked Today gets the title", async (t) => {
  const startedAt = Date.now() - 18 * 60_000;
  const endedAt = Date.now();
  const review = { status: "pending" as const, startedAt, endedAt };
  const taskTitle = "Only on Today";
  const timer = { phase: "work", startedAt, endsAt: startedAt + 25 * 60_000 };
  const focus = {
    ...timer,
    review: { ...review, taskTitle, canCredit: true },
  };
  const lock = fakeLock(true);
  const hub = createHub("b1", defs({ fetches: 0 }, { focus: () => focus }, 60_000), lock);
  const clock = fakeConn();
  const today = fakeConn();
  const lockedState = await stateFor(hub, "clock", "b1", lock.isLocked);
  assert.deepEqual(lockedState.focus, timer);
  t.after(subscribe(clock, hub, "clock").close);
  t.after(subscribe(today, hub, "today").close);
  const railUpdates = () => updatesOf(clock).filter((m) => m.topic === "today:focus-rail");
  assert.deepEqual(
    railUpdates().map((m) => m.data),
    [timer],
  ); // cached subscribe
  await hub.forceRefresh("focus");
  assert.deepEqual(
    railUpdates().map((m) => m.data),
    [timer, timer],
  ); // live push
  assert.ok(!updatesOf(today).some((m) => m.topic === "today:focus"));

  lock.set(false);
  assert.deepEqual(railUpdates().at(-1)?.data, {
    ...focus,
    review,
  });
  assert.deepEqual(updatesOf(today).find((m) => m.topic === "today:focus")?.data, focus);
  for (const tab of ["clock", "glm"] as const) {
    const state = await stateFor(hub, tab, "b1", lock.isLocked);
    assert.deepEqual(state.focus.review, review);
    assert.equal(state.tracker.current, null);
    assert.equal(state.today.rows, null);
  }
  assert.equal(
    (await stateFor(hub, "today", "b1", lock.isLocked)).focus.review?.taskTitle,
    taskTitle,
  );

  const inFlight = stateFor(hub, "clock", "b1", lock.isLocked);
  lock.set(true);
  assert.equal((await inFlight).focus.review, undefined);
});

test("glm tab payload carries the slim usage summary, not the hourly series", async () => {
  const counter: Counter = { fetches: 0 };
  const hub = createHub(
    "b1",
    defs(counter, {
      "glm-usage": () => ({
        calls: 3,
        tokens: 9000,
        models: [{ name: "glm-4.7", tokens: 9000 }],
        hours: 24,
        hourlyTokens: [1, 2, 3],
        hourlyLabels: ["00:00"],
        tools: [{ name: "联网搜索", count: 2 }],
      }),
    }),
  );
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "glm");
  await waitFor(() => updatesOf(conn).some((m) => m.topic === "glm:usage"), 1000, "usage update");

  const usage = updatesOf(conn).find((m) => m.topic === "glm:usage");
  assert.ok(usage);
  assert.deepEqual(usage.data, {
    ok: true,
    stale: false,
    error: null,
    fetchedAt: "fetchedAt" in usage.data ? usage.data.fetchedAt : undefined,
    usage: {
      calls: 3,
      tokens: 9000,
      models: [{ name: "glm-4.7", tokens: 9000 }],
      tools: [{ name: "联网搜索", count: 2 }],
    },
  });
  handle.close();
});

test("a source with zero subscribers stops calling upstream", async () => {
  const counter: Counter = { fetches: 0 };
  const hub = createHub("b1", defs(counter));
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "clock");
  await waitFor(() => counter.fetches >= 2, 1000, "timer ticks");
  handle.close();

  const at = counter.fetches;
  await sleep(60); // several intervals pass with nobody listening
  assert.equal(counter.fetches, at);
});

test("failure keeps the previous numbers and flags stale; a first-ever failure stays uncached", async () => {
  const counter: Counter = { fetches: 0 };
  let fail = false;
  const hub = createHub("b1", {
    ...defs(counter),
    "glm-quota": {
      intervalMs: 15, // short window so the next get refetches deterministically
      lockedIntervalMs: 15,
      fetch: async () => {
        counter.fetches += 1;
        if (fail) throw new Error("upstream down");
        return {
          level: "",
          fiveHour: { pct: 42, remainPct: 58, bar: 42, resetMs: 99 },
          weekly: null,
          mcp: null,
        };
      },
      empty: () => ({ level: "", fiveHour: null, weekly: null, mcp: null }),
    },
    tavily: {
      intervalMs: 10_000,
      lockedIntervalMs: 10_000,
      fetch: async () => {
        counter.fetches += 1;
        throw new Error("never worked");
      },
      empty: () => null,
    },
  });

  const good = await hub.get("glm-quota");
  assert.equal(good.ok, true);
  fail = true;
  await sleep(30); // cache window lapses -> the next get refetches

  // Stale shape on the regular cadence path: same numbers, flagged, error
  // recorded. (forceRefresh's full-clear is the write path's own semantic.)
  const stale = await hub.get("glm-quota");
  assert.equal(stale.ok, false);
  assert.equal(stale.stale, true);
  assert.match(stale.error ?? "", /upstream down/);
  assert.deepEqual((stale.payload as { fiveHour: unknown }).fiveHour, {
    pct: 42,
    remainPct: 58,
    bar: 42,
    resetMs: 99,
  });

  // A source that never succeeded serves the empty body and retries on the
  // next read instead of caching the failure.
  const first = await hub.get("tavily");
  assert.equal(first.ok, false);
  assert.equal(first.payload, null); // empty() body
  const before = counter.fetches;
  await hub.get("tavily");
  assert.ok(counter.fetches > before);
});

test("forceRefresh drains the in-flight read and answers with post-write data", async () => {
  const counter: Counter = { fetches: 0 };
  let generation = 0;
  let gate: { promise: Promise<void>; open: () => void } | null = null;
  const makeGate = () => {
    let open!: () => void;
    const promise = new Promise<void>((r) => {
      open = r;
    });
    return { promise, open };
  };
  const hub = createHub("b1", {
    ...defs(counter),
    today: {
      intervalMs: 10_000, // no timer interference
      lockedIntervalMs: 10_000,
      fetch: async () => {
        counter.fetches += 1;
        if (gate) {
          // Hold exactly the gated round; later rounds run free.
          const g = gate;
          gate = null;
          await g.promise;
        }
        generation += 1;
        return { count: generation, rows: null };
      },
      empty: () => ({ count: null, rows: null }),
    },
  });

  // A read is in flight (held at the gate) when the write lands.
  const g = makeGate();
  gate = g;
  const held = hub.get("today");
  await waitFor(() => counter.fetches >= 1, 1000, "held round started");
  const forced = hub.forceRefresh("today"); // parks on the drain
  g.open();
  const [heldState, forcedState] = await Promise.all([held, forced]);

  // Two upstream rounds ran, and the forced answer reflects the second one.
  assert.ok(counter.fetches >= 2);
  assert.equal((heldState.payload as { count: number }).count, 1);
  assert.ok((forcedState.payload as { count: number }).count >= 2);
});

test("a first-ever failure still reaches subscribers, flagged stale — not silence", async () => {
  const counter: Counter = { fetches: 0 };
  const hub = createHub("b1", {
    ...defs(counter),
    today: {
      intervalMs: 10_000,
      lockedIntervalMs: 10_000,
      fetch: async () => {
        counter.fetches += 1;
        throw new Error("down from the start");
      },
      empty: () => ({ count: null, rows: null }),
    },
  });
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "today"); // declares glm:rail + today:full
  await waitFor(
    () => updatesOf(conn).some((m) => m.topic === "today:full"),
    1000,
    "failure update",
  );

  const full = updatesOf(conn).find((m) => m.topic === "today:full");
  assert.ok(full && "rows" in full.data);
  assert.equal(full.data.ok, false);
  assert.equal(full.data.stale, true);
  assert.deepEqual(full.data.rows, null); // empty body, never zeros
  handle.close();
});

test("a global lock transition broadcasts to everyone and stretches the cadence", async () => {
  const counter: Counter = { fetches: 0 };
  const lock = fakeLock(false);
  const hub = createHub("b1", defs(counter, {}, 15, 5000), lock);
  const connA = fakeConn();
  const connB = fakeConn();
  const handleA = subscribe(connA, hub, "clock");
  const handleB = subscribe(connB, hub, "clock");

  // Unlocked cadence runs; hello reflects the unlocked state.
  await waitFor(() => counter.fetches >= 2, 1000, "unlocked ticks");
  const hello = connA.sent.find((m) => m.type === "hello");
  assert.ok(hello && hello.type === "hello" && hello.locked === false);

  // The server-side lock flips: both connections hear the edge, and the
  // cadence collapses to the locked interval within this test's window.
  lock.set(true);
  for (const c of [connA, connB]) {
    const msg = c.sent.find((m) => m.type === "locked");
    assert.deepEqual(msg && msg.type === "locked" ? [msg.locked] : null, [true]);
  }
  const at = counter.fetches;
  await sleep(80);
  assert.equal(counter.fetches, at); // 5s locked interval -> nothing fired

  // A manual refresh past the floor still forces a round, then acks.
  handleA.message(JSON.stringify({ type: "refresh" }));
  await waitFor(() => connA.sent.some((m) => m.type === "ack"), 1000, "ack");
  assert.ok(counter.fetches > at);
  handleA.close();
  handleB.close();
});

test("hello carries the locked level so a reconnecting page self-corrects", async () => {
  const counter: Counter = { fetches: 0 };
  const lock = fakeLock(true);
  const hub = createHub("b1", defs(counter), lock);
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "clock");
  const hello = conn.sent.find((m) => m.type === "hello");
  assert.ok(hello && hello.type === "hello" && hello.locked === true);
  handle.close();
});

test("an upstream floor absorbs refresh bursts without re-fetching", async (t) => {
  const counter: Counter = { fetches: 0 };
  // Today declares the rail, list, workday stats, current task and local timer.
  // Bursts inside the floor must serve cache; the one after it may fetch.
  const made = defs(counter, {}, 15);
  made["glm-quota"].floorMs = 300;
  made.codex.floorMs = 300;
  made.today.floorMs = 300;
  made["today-stats"].floorMs = 300;
  made.tracker.floorMs = 300;
  made.focus.floorMs = 300;
  const hub = createHub("b1", made);
  const conn = fakeConn();
  const handle = subscribe(conn, hub, "today");
  t.after(() => handle.close());

  await waitFor(() => counter.fetches >= 1, 1000, "first fetch");
  const at = counter.fetches;

  // Three refreshes back-to-back: all ack, none re-fetch.
  for (let i = 0; i < 3; i++) {
    handle.message(JSON.stringify({ type: "refresh" }));
    await waitFor(() => conn.sent.filter((m) => m.type === "ack").length === i + 1, 1000, "ack");
  }
  await sleep(30);
  assert.equal(counter.fetches, at);

  // Past the floor a refresh fetches again.
  await sleep(300);
  handle.message(JSON.stringify({ type: "refresh" }));
  await waitFor(() => counter.fetches > at, 2000, "post-floor fetch");
  handle.close();
});
