import assert from "node:assert/strict";
import { test } from "node:test";
import { createTaskApi, orderToday, TaskApiError } from "./superProductivity.ts";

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

test("unauthorized responses, malformed results and network errors never pass through upstream details", async () => {
  const secret = async (key: string) =>
    key === "SUPER_PRODUCTIVITY_API" ? "https://sp.invalid" : "fixture";
  const denied = createTaskApi(
    secret,
    async () => new Response("private response", { status: 401 }),
  );
  await assert.rejects(denied.current(), { message: "SP 拒绝了凭据" });
  const offline = createTaskApi(secret, async () => {
    throw new Error("private transport cause");
  });
  await assert.rejects(offline.start("id"), { message: "无法连接 SP 桌面端", uncertain: true });
  const malformed = createTaskApi(secret, async () => Response.json({ data: "private response" }));
  await assert.rejects(malformed.current(), { message: "SP 返回了无法识别的数据" });
});

test("resume checks active task state and distinguishes missing tasks from API failures", async () => {
  const api = createTaskApi(
    async (name) => (name === "SUPER_PRODUCTIVITY_API" ? "http://sp.invalid" : "fixture"),
    async (url, init) => {
      const id = url.pathname.split("/").at(-1);
      assert.equal(url.search, "?source=active");
      assert.equal(init.method, "GET");
      if (id === "archived") return new Response(null, { status: 404 });
      if (id === "offline") return new Response(null, { status: 503 });
      return Response.json({ ok: true, data: { id, isDone: id === "done" } });
    },
  );
  assert.equal(await api.resumable("active"), true);
  assert.equal(await api.resumable("done"), false);
  assert.equal(await api.resumable("archived"), false);
  await assert.rejects(api.resumable("offline"), { status: 503 });
});
