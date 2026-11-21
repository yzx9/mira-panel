import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskApi, DispatchCancelled, orderToday, TaskApiError } from "./superProductivity.ts";

const fixtureSecret = async (key: string) =>
  key === "SUPER_PRODUCTIVITY_API" ? "https://sp.invalid" : "fixture";

const task = (id: string, fields: object = {}) => ({ id, title: id, ...fields });

test("Today follows the saved root and child order, without dropping unsorted or orphan tasks", () => {
  const scheduledAt = 1_800_000_000_000;
  const { rows, count } = orderToday(
    [
      task("unsorted"),
      task("b", { scheduledAt, dueWithTime: scheduledAt, notes: "private" }),
      task("child-a", { parentId: "a" }),
      task("a", { subTaskIds: ["child-b", "child-a"] }),
      task("orphan", { parentId: "missing" }),
      task("child-b", { parentId: "a" }),
      task("done", { isDone: true }),
    ],
    [{ id: "TODAY", taskIds: ["missing", "a", "b", "done", "child-a"] }],
  );
  assert.ok(rows);
  assert.equal(count, 6);
  assert.deepEqual(
    rows.map(({ id, depth }) => [id, depth]),
    [
      ["a", 0],
      ["child-b", 1],
      ["child-a", 1],
      ["b", 0],
      ["unsorted", 0],
      ["orphan", 0],
    ],
  );
  assert.equal(rows[3]?.scheduledAt, scheduledAt);
  assert.equal("notes" in rows[3]!, false);
});

test("Today reports cumulative SP time, not just today's work log", () => {
  const m = 60_000;
  const { rows } = orderToday(
    [task("a", { timeSpent: 20 * m, timeEstimate: 60 * m, timeSpentOnDay: { "2026-11-20": m } })],
    [],
  );
  assert.equal(rows?.[0]?.effort, "20m/1h");
  assert.equal("timeSpentOnDay" in rows![0]!, false);
});

test("SP sends only bounded writes, rotates credentials per call, and does not follow redirects", async () => {
  const calls: {
    path: string;
    method: string | undefined;
    body: string | undefined;
    auth: string | null;
  }[] = [];
  let token = "first-fixture";
  const api = createTaskApi(
    async (key) => (key === "SUPER_PRODUCTIVITY_API" ? "https://sp.invalid" : token),
    async (input, init) => {
      const url = new URL(String(input));
      assert.equal(init?.redirect, "error");
      calls.push({
        path: url.pathname + url.search,
        method: init?.method,
        body: init?.body,
        auth: new Headers(init?.headers).get("authorization"),
      });
      return Response.json({
        ok: true,
        data: url.pathname === "/task-control/current" ? null : [],
      });
    },
  );
  assert.deepEqual(await api.list(), { rows: [], count: 0 });
  assert.equal(await api.current(), null);
  await api.start("task_A-1");
  token = "second-fixture";
  await api.done("task_A-1");
  await api.stop();
  await assert.rejects(api.start("../tags"), TaskApiError);
  assert.deepEqual(
    calls.map(({ path, method }) => [method, path]),
    [
      ["GET", "/tasks?tagId=TODAY&includeDone=true"],
      ["GET", "/tags"],
      ["GET", "/task-control/current"],
      ["POST", "/tasks/task_A-1/start"],
      ["PATCH", "/tasks/task_A-1"],
      ["POST", "/task-control/stop"],
    ],
  );
  assert.equal(calls[4]?.body, '{"isDone":true}');
  assert.equal(calls[4]?.auth, "Bearer second-fixture");
});

test("SP day reads require the same active leaf and a supported millisecond ledger", async () => {
  const date = "2026-11-21";
  let reply: unknown;
  const api = createTaskApi(fixtureSecret, async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(url.pathname + url.search, "/tasks/leaf?source=active");
    return Response.json({ ok: true, data: reply });
  });
  reply = task("leaf", { subTaskIds: [], timeSpentOnDay: { [date]: 500, "2026-11-20": 1000 } });
  assert.equal(await api.daySpent("leaf", date), 500);
  reply = task("leaf", { parentId: "parent", subTaskIds: [], timeSpentOnDay: {} });
  assert.equal(await api.daySpent("leaf", date), 0);
  reply = task("leaf", { subTaskIds: ["child"], timeSpentOnDay: { [date]: 1000 } });
  assert.equal(await api.daySpent("leaf", date), null);
  reply = task("leaf", { timeSpentOnDay: {} });
  assert.equal(await api.daySpent("leaf", date), null);
  for (const ledger of [
    undefined,
    null,
    [],
    "{}",
    ...[null, "100", -1, 1.25, 86400001].map((v) => ({ [date]: v })),
  ]) {
    reply = task("leaf", { subTaskIds: [], timeSpentOnDay: ledger });
    assert.equal(await api.daySpent("leaf", date), null);
  }
  reply = task("other", { subTaskIds: [], timeSpentOnDay: {} });
  await assert.rejects(api.daySpent("leaf", date), {
    message: "SP 返回了不同的任务",
    uncertain: false,
  });
});

test("SP time writes are additive and reject unverifiable successful acknowledgements", async () => {
  const date = "2026-11-21";
  let reply: unknown = task("leaf", { subTaskIds: [], timeSpentOnDay: { [date]: 2300 } });
  const api = createTaskApi(fixtureSecret, async (url, init) => {
    assert.equal(init.method, "POST");
    assert.equal(url.pathname + url.search, "/tasks/leaf/time");
    assert.equal(init.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(init.body!), { date, duration: 2100 });
    return Response.json({ ok: true, data: reply });
  });
  assert.equal(await api.addTime("leaf", date, 2100), 2300);
  for (const invalid of [
    null,
    { id: "other", subTaskIds: [], timeSpentOnDay: { [date]: 2300 } },
    task("leaf", { subTaskIds: [], timeSpentOnDay: { [date]: 2000 } }),
    task("leaf", { subTaskIds: [], timeSpentOnDay: {} }),
  ]) {
    reply = invalid;
    await assert.rejects(api.addTime("leaf", date, 2100), {
      message: "SP 返回了无法核对的工时",
      uncertain: true,
    });
  }
});

test("invalid task, date, and durations never reach the SP transport", async () => {
  const api = createTaskApi(fixtureSecret, async () => assert.fail("Unexpected SP request"));
  await assert.rejects(api.daySpent("../tags", "2026-11-21"), TaskApiError);
  await assert.rejects(api.addTime("bad?id=x", "2026-11-21", 1), TaskApiError);
  for (const date of [
    "2026-02-29",
    "2026-11-31",
    "2026-1-01",
    "0000-01-01",
    "2026-11-21T00:00:00Z",
  ]) {
    await assert.rejects(api.daySpent("leaf", date), { uncertain: false });
    await assert.rejects(api.addTime("leaf", date, 1), { uncertain: false });
  }
  for (const duration of [0, -1, 0.1, Number.NaN, Infinity, 86400001]) {
    await assert.rejects(api.addTime("leaf", "2026-11-21", duration), { uncertain: false });
  }
});

test("SP stop and addTime both recheck authorization after the asynchronous credential lookup", async () => {
  for (const action of ["stop", "add"] as const) {
    let unblock!: () => void;
    const blocked = new Promise<void>((resolve) => (unblock = resolve));
    let allowed = true;
    let checked = false;
    const api = createTaskApi(
      async (key) => {
        await blocked;
        return fixtureSecret(key);
      },
      async () => assert.fail("Cancelled write reached SP"),
    );
    const guard = () => {
      checked = true;
      return allowed;
    };
    const pending =
      action === "stop" ? api.stop(guard) : api.addTime("leaf", "2026-11-21", 1, guard);
    assert.equal(checked, false);
    allowed = false;
    unblock();
    await assert.rejects(pending, DispatchCancelled);
    assert.equal(checked, true);
  }
});

test("unauthorized responses, malformed results and network errors never pass through upstream details", async () => {
  const denied = createTaskApi(
    fixtureSecret,
    async () => new Response("private response", { status: 401 }),
  );
  await assert.rejects(denied.current(), { message: "SP 拒绝了凭据" });
  const offline = createTaskApi(fixtureSecret, async () => {
    throw new Error("private transport cause");
  });
  await assert.rejects(offline.start("id"), { message: "无法连接 SP 桌面端", uncertain: true });
  const malformed = createTaskApi(fixtureSecret, async () =>
    Response.json({ data: "private response" }),
  );
  await assert.rejects(malformed.current(), { message: "SP 返回了无法识别的数据" });
});
