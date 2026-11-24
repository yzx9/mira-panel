// Route-level tests for the lock API: header guard, PIN outcomes, the
// locked page redirect and the write-route 403. The hub is stubbed to the
// never-fetched shape (stateFor only reads it); the lock is the real module
// on a temp file with an injected PIN and a tiny backoff ladder.

import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { createApp } from "./app.ts";
import type { AnySourceState, Hub } from "./hub.ts";
import { createLock, type LockModule } from "./lock.ts";

const NEVER: AnySourceState = {
  ok: false,
  stale: false,
  error: null,
  fetchedAt: "—",
  fetchedDate: "",
  payload: null,
};

/** Just enough Hub for stateFor: every read is the never-fetched stub. */
const stubHub = {
  get: () => Promise.resolve(NEVER),
  peek: () => null,
  forceRefresh: () => Promise.resolve(NEVER),
  touch: () => undefined,
  dump: () => ({ today: NEVER, "today-stats": NEVER, tracker: NEVER, focus: NEVER, tavily: NEVER }),
  attach: () => ({ message: () => undefined, close: () => undefined }),
} as unknown as Hub;

async function testApp(
  pins: string[] | null,
  controllerKey: string | null = null,
  now?: () => number,
): Promise<{
  app: ReturnType<typeof createApp>;
  lock: LockModule;
  focusEvents: string[];
  rendered: () => { tab: string; locked: boolean; pinConfigured: boolean } | null;
}> {
  const dir = await mkdtemp(join(tmpdir(), "mira-app-"));
  const lock = await createLock({
    file: join(dir, "leases.json"),
    leaseMs: 60_000,
    now,
    backoffBaseMs: 1,
    readPin: async () => (pins ? (pins[0] ?? null) : null),
    readControllerKey: async () => controllerKey,
  });
  // Echo stub: the page handler's arguments are the assertion surface.
  let rendered: { tab: string; locked: boolean; pinConfigured: boolean } | null = null;
  const focusEvents: string[] = [];
  const app = createApp({
    build: "t",
    hub: stubHub,
    focus: {
      async execute(action) {
        if (action.kind === "done" && action.id === "undoable")
          return { result: "ok", undoToken: "fixture-receipt" };
        if (action.kind === "undo-done") {
          focusEvents.push(`${action.kind}:${action.id}`);
          return action.id === "undoable" && action.undoToken === "fixture-receipt"
            ? "ok"
            : "undo-conflict";
        }
        if ("scheduledAt" in action) {
          focusEvents.push(`${action.kind}:${action.id}:${action.scheduledAt}`);
          return action.id === "changed" ? "schedule-conflict" : "ok";
        }
        focusEvents.push(
          action.kind === "review"
            ? `review:${action.startedAt}:${action.decision ?? "ignore"}`
            : action.kind,
        );
        return "ok";
      },
      async leave() {
        assert.equal(lock.isLocked(), true);
        focusEvents.push("leave");
      },
      async returned() {
        focusEvents.push("return");
      },
    },
    lock,
    renderPage: async (tab, _state, locked, pinConfigured) => {
      rendered = { tab, locked, pinConfigured };
      return "<html>x</html>";
    },
    staticRoots: [],
    clientInfo: () => null,
  });
  return { app, lock, focusEvents, rendered: () => rendered };
}

const WRITE = { "X-Panel-Write": "1", "Content-Type": "application/json" };

test("raw diagnostics omit all task caches and workday aggregates", async () => {
  const { app } = await testApp(null);
  const res = await app.request("/api/raw");
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { sources: { tavily: NEVER }, client: null });
});

test("lock/unlock routes enforce the write header and the PIN", async () => {
  const { app } = await testApp(["1234"]);

  // Header first: without it neither route does anything.
  assert.equal((await app.request("/api/lock", { method: "POST" })).status, 400);
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' }))
      .status,
    200,
  );

  // Wrong PIN -> 403; malformed bodies -> 400.
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"0000"}' }))
      .status,
    403,
  );
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: "nope" })).status,
    400,
  );
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":42}' }))
      .status,
    400,
  );

  // Lock -> 200, and it actually locks (the redirect below proves it).
  assert.equal((await app.request("/api/lock", { method: "POST", headers: WRITE })).status, 200);
  const redirected = await app.request("/glm");
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.get("Location"), "/");

  // The write route is 403 while locked, live again after a correct PIN.
  assert.equal(
    (await app.request("/api/today/tasks/7/done", { method: "POST", headers: WRITE })).status,
    403,
  );
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' }))
      .status,
    200,
  );
  const page = await app.request("/glm");
  assert.equal(page.status, 200);
});

test("Today aliases the old page and permits only guarded task commands", async () => {
  const { app, rendered } = await testApp(["1234"]);
  assert.equal((await app.request("/vikunja")).headers.get("Location"), "/");
  for (const path of ["/api/today/tasks/test-1/start", "/api/today/pause"]) {
    assert.equal((await app.request(path, { method: "POST", headers: WRITE })).status, 403);
  }
  await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' });
  assert.equal((await app.request("/vikunja")).headers.get("Location"), "/today");
  assert.equal((await app.request("/today")).status, 200);
  for (const path of ["/api/today/resume", "/api/today/stop"]) {
    assert.equal((await app.request(path, { method: "POST", headers: WRITE })).status, 405);
  }
  assert.equal((await app.request("/api/today/pause", { method: "POST" })).status, 400);
  assert.equal(rendered()?.tab, "today");
  assert.equal(
    (await app.request("/api/today/tasks/test-1/start", { method: "POST" })).status,
    400,
  );
  assert.equal(
    (await app.request("/api/today/tasks/bad%2Fid/start", { method: "POST", headers: WRITE }))
      .status,
    400,
  );
  assert.equal(
    (await app.request("/api/today/tasks/test-1/delete", { method: "POST", headers: WRITE }))
      .status,
    405,
  );
  for (const path of [
    "/api/today/tasks/test-1/start",
    "/api/today/tasks/test-1/done",
    "/api/today/pause",
  ]) {
    const response = await app.request(path, { method: "POST", headers: WRITE });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { result: "ok" });
  }
});

test("undo is a guarded, scoped write and the receipt is returned only with done", async () => {
  const { app, focusEvents } = await testApp(["1234"]);
  const post = (url: string, body?: unknown, headers: Record<string, string> = WRITE) =>
    app.request(url, { method: "POST", headers, body: JSON.stringify(body) });
  const path = "/api/today/tasks/undoable/undo-done";
  assert.equal((await post(path, {})).status, 403);
  await post("/api/unlock", { pin: "1234" });
  assert.equal((await post(path, {}, {})).status, 400);
  assert.equal(
    (await post("/api/today/tasks/bad%2Fid/undo-done", { undoToken: "fixture" })).status,
    400,
  );
  for (const body of [
    undefined,
    null,
    {},
    { undoToken: "" },
    { undoToken: 1 },
    { undoToken: "x".repeat(129) },
  ])
    assert.equal((await post(path, body)).status, 400);
  assert.deepEqual(focusEvents, ["return"]);
  const done = await post("/api/today/tasks/undoable/done");
  assert.deepEqual(await done.json(), { result: "ok", undoToken: "fixture-receipt" });
  const conflict = await post(path, { undoToken: "wrong" });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { result: "undo-conflict" });
  assert.deepEqual(await (await post(path, { undoToken: "fixture-receipt" })).json(), {
    result: "ok",
  });
});

test("schedule writes require an unlock, a valid expected occurrence, and the write header", async () => {
  const { app, focusEvents } = await testApp(["1234"]);
  const scheduledAt = 1_800_000_000_000;
  const path = "/api/today/tasks/task-1/snooze";
  const request = (url: string, value?: unknown, headers = WRITE) =>
    app.request(url, { method: "POST", headers, body: JSON.stringify(value) });
  assert.equal((await request(path, { scheduledAt })).status, 403);
  await request("/api/unlock", { pin: "1234" });
  assert.equal((await app.request(path, { method: "POST" })).status, 400);
  for (const value of [
    undefined,
    null,
    {},
    { scheduledAt: -1 },
    { scheduledAt: "1800000000000" },
  ]) {
    assert.equal((await request(path, value)).status, 400);
  }
  assert.equal(
    (await request("/api/today/tasks/bad%2Fid/clear-time", { scheduledAt })).status,
    400,
  );
  assert.equal((await request(path, { scheduledAt })).status, 200);
  const conflict = await request("/api/today/tasks/changed/clear-time", { scheduledAt });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { result: "schedule-conflict" });
  assert.deepEqual(focusEvents, [
    "return",
    `snooze:task-1:${scheduledAt}`,
    `clear-time:changed:${scheduledAt}`,
  ]);
});

test("only an explicit lock or verified Mac goodbye can request a stop", async () => {
  let now = 1;
  const { app, lock, focusEvents } = await testApp(["1234"], "device", () => now);
  const post = (path: string, body?: object) =>
    app.request(path, { method: "POST", headers: WRITE, body: body && JSON.stringify(body) });
  await post("/api/unlock", { pin: "1234" });
  now += 120_000;
  assert.equal(lock.isLocked(), true);
  await post("/api/lock"); // redundant manual lock cannot stop while already locked
  assert.equal((await post("/api/presence", { key: "wrong", present: false })).status, 403);
  assert.deepEqual(focusEvents, ["return"]);
  await post("/api/presence", { key: "device", present: false }); // authentic even after expiry
  assert.deepEqual(focusEvents, ["return", "leave"]);
  await post("/api/presence", { key: "device", present: true }); // legacy renewal is not a cycle
  assert.equal(lock.isLocked(), true);
  await post("/api/unlock", { pin: "1234" });
  await post("/api/lock");
  assert.deepEqual(focusEvents, ["return", "leave", "return", "leave"]);
});

test("manual lock fences old remote reports and releases only for a current screen cycle", async () => {
  const { app, lock, focusEvents } = await testApp(["1234"], "device");
  const post = (body: object, headers: Record<string, string> = WRITE) =>
    app.request("/api/presence", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  const handshake = { key: "device", kind: "handshake" };
  assert.equal((await post(handshake, {})).status, 400);
  assert.equal((await post({ ...handshake, key: "wrong" })).status, 403);
  const report = (kind: string, present: boolean, generation?: string) =>
    post({ key: "device", kind, present, generation });
  const token = async (reset = false) => {
    const response = await post({ ...handshake, reset });
    assert.equal(response.status, 200);
    const body = (await response.json()) as { generation: string };
    assert.equal(typeof body.generation, "string");
    return body.generation;
  };
  const before = await token();
  await report("snapshot", true, before);
  assert.deepEqual(focusEvents, ["return"]);
  await app.request("/api/lock", { method: "POST", headers: WRITE });
  const current = await token();
  assert.notEqual(current, before);
  for (const generation of [before, undefined]) {
    await report("edge", false, generation);
    await report("edge", true, generation);
  }
  await report("snapshot", false, current);
  await report("edge", true, current); // no real post-lock departure yet
  await post({ key: "device", present: true });
  await report("snapshot", true, current);
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(focusEvents, ["return", "leave"]);
  await report("edge", false, current);
  await report("edge", false, current);
  await report("snapshot", true, current); // a helper restart is not an unlock edge
  assert.equal(lock.isLocked(), true);
  await report("edge", true, current);
  assert.equal(lock.isLocked(), false);
  await report("snapshot", true, current);
  assert.deepEqual(focusEvents, ["return", "leave", "return"]);
  const next = await token(true);
  assert.notEqual(next, current);
  await report("edge", false, next);
  await report("snapshot", true, current); // canceled POST from previous connection
  await report("edge", false, next); // duplicate goodbye
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(focusEvents, ["return", "leave", "return", "leave"]);
});

test("review acknowledgement is a guarded write with an interval timestamp", async () => {
  const { app, focusEvents } = await testApp(["1234"]);
  const review = (body: string, headers = WRITE) =>
    app.request("/api/today/review", { method: "POST", headers, body });
  assert.equal((await review('{"startedAt":123}')).status, 403);
  await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' });
  assert.equal(
    (
      await review('{"startedAt":123}', {
        "X-Panel-Write": "0",
        "Content-Type": "application/json",
      })
    ).status,
    400,
  );
  assert.equal((await review('{"startedAt":-1}')).status, 400);
  assert.equal((await review('{"startedAt":123,"decision":"edit"}')).status, 400);
  assert.equal((await review('{"startedAt":123}')).status, 200);
  assert.equal((await review('{"startedAt":124,"decision":"credit"}')).status, 200);
  assert.deepEqual(focusEvents, ["return", "review:123:ignore", "review:124:credit"]);
});

test("an unconfigured PIN makes unlock answer 503", async () => {
  const { app } = await testApp(null);
  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' }))
      .status,
    503,
  );
});

test("the page handler passes lock state and pinConfigured to SSR", async () => {
  const { app, rendered } = await testApp(["1234"]);
  await app.request("/api/lock", { method: "POST", headers: WRITE });

  assert.equal((await app.request("/clock")).status, 200);
  assert.deepEqual(rendered(), { tab: "clock", locked: true, pinConfigured: true });

  assert.equal(
    (await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' }))
      .status,
    200,
  );
  assert.equal((await app.request("/glm")).status, 200);
  assert.deepEqual(rendered(), { tab: "glm", locked: false, pinConfigured: true });
});

test("the presence route maps key outcomes to 400/403/503/200 and unlocks", async () => {
  const { app } = await testApp(["1234"], "sekret");
  const post = (body: string, withHeader = true) =>
    app.request("/api/presence", {
      method: "POST",
      headers: withHeader ? WRITE : { "Content-Type": "application/json" },
      body,
    });

  assert.equal((await post('{"key":"k","present":true}', false)).status, 400); // header first
  assert.equal((await post("nope")).status, 400); // bad JSON
  assert.equal((await post('{"key":"k"}')).status, 400); // missing present
  assert.equal((await post('{"key":"nope","present":true}')).status, 403); // wrong key

  const unconfigured = await testApp(["1234"], null);
  assert.equal(
    (
      await unconfigured.app.request("/api/presence", {
        method: "POST",
        headers: WRITE,
        body: '{"key":"k","present":true}',
      })
    ).status,
    503,
  );

  // Right key, present:true -> unlocked (the redirect proves it).
  assert.equal((await post('{"key":"sekret","present":true}')).status, 200);
  assert.equal((await app.request("/glm")).status, 200);

  // present:false is the goodbye: everything re-locks, PIN leases included.
  await app.request("/api/unlock", { method: "POST", headers: WRITE, body: '{"pin":"1234"}' });
  assert.equal((await post('{"key":"sekret","present":false}')).status, 200);
  assert.equal((await app.request("/glm")).status, 302);
});
