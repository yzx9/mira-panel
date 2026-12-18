import assert from "node:assert/strict";
import { test } from "node:test";
import { fmtDate, fmtTime } from "@mira-panel/shared";
import {
  createTaskApi,
  DispatchCancelled,
  orderToday,
  TaskApiError,
  validScheduledAt,
} from "./superProductivity.ts";
import { spWorkday } from "./todayStats.ts";

const fixtureSecret = async (key: string) => {
  if (key === "SUPER_PRODUCTIVITY_API") return "https://sp.invalid";
  return key === "SUPER_PRODUCTIVITY_TOKEN" ? "fixture" : null;
};

const task = (id: string, fields: object = {}) => ({ id, title: id, ...fields });

test("Today follows the saved root and child order, without dropping unsorted or orphan tasks", () => {
  const scheduledAt = 1_800_000_000_000;
  const { rows, count } = orderToday(
    [
      task("unsorted"),
      task("b", { scheduledAt, dueWithTime: scheduledAt, notes: "private" }),
      task("child-a", { parentId: "a" }),
      task("a", { subTaskIds: ["child-b", "child-a", "child-a"] }),
      task("orphan", { parentId: "missing" }),
      task("child-b", { parentId: "a" }),
      task("done", { isDone: true }),
      task("unsorted"),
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
  assert.equal(rows[3]?.sourceRank, 1);
  assert.deepEqual(rows[0]?.childIds, ["child-b", "child-a"]);
  assert.equal(rows[1]?.parentId, "a");
  assert.equal(rows[5]?.parentId, "missing");
  assert.equal("notes" in rows[3]!, false);
});

test("Today projects only usable project, non-virtual tag and deadline metadata", () => {
  const dueWithTime = 1_800_000_000_000;
  const deadlineWithTime = dueWithTime + 86_400_000;
  const deadline = new Date(deadlineWithTime);
  const { rows, todayStr } = orderToday(
    [
      task("dated", {
        projectId: "p",
        tagIds: ["TODAY", "tag", "tag", "unknown", null],
        dueWithTime,
        deadlineWithTime,
        deadlineDay: "2026-10-03",
      }),
      task("date-only", { deadlineWithTime: 0.5, deadlineDay: "2026-11-21" }),
      task("no-metadata", {
        projectId: "unknown",
        tagIds: ["TODAY", "empty"],
        dueWithTime,
        deadlineDay: "2026-11-31",
      }),
    ],
    [
      { id: "TODAY", title: "Today", taskIds: ["dated"] },
      { id: "tag", title: " Deep work " },
      { id: "empty", title: " " },
      null,
    ],
    {
      projects: [{ id: "p", title: " Project " }],
      status: { todayStr: "2026-11-20", currentTask: { title: "private current" } },
    },
  );
  assert.equal(todayStr, "2026-11-20");
  assert.equal(rows?.[0]?.projectName, "Project");
  assert.equal(rows?.[0]?.title, "dated");
  assert.equal(rows?.[0]?.meta, `#Deep work @${fmtDate(deadline)} ${fmtTime(deadline)}`);
  assert.equal(rows?.[2]?.projectName, undefined);
  assert.equal(rows?.[0]?.when, fmtTime(new Date(dueWithTime)));
  assert.equal(rows?.[1]?.meta, "@2026-11-21");
  assert.equal(rows?.[2]?.meta, undefined);
  assert.equal(orderToday([], [], { status: { todayStr: "2026-02-29" } }).todayStr, undefined);
});

test("Today uses one conditional bulk read for missing direct child times and never exposes other tasks", async () => {
  const start = 1_800_000_000_000;
  const reads: string[] = [];
  const api = createTaskApi(fixtureSecret, async (url, { method }) => {
    const path = url.pathname + url.search;
    assert.equal(method, "GET");
    reads.push(path);
    const replies: Record<string, unknown> = {
      "/tasks?tagId=TODAY&includeDone=true": [
        task("parent", { subTaskIds: ["visible", "done", "outside"] }),
        task("visible", { parentId: "parent", dueWithTime: start, subTaskIds: ["grandchild"] }),
        task("done", { parentId: "parent", isDone: true, dueWithTime: start + 2000 }),
        task("other-parent", { subTaskIds: ["other-child", "broken-parent"] }),
      ],
      "/tags": [],
      "/projects": [],
      "/status": { todayStr: "2026-11-21" },
      "/tasks?source=active&includeDone=true": [
        task("outside", { parentId: "parent", isDone: true, dueWithTime: start + 1000 }),
        task("grandchild", { parentId: "visible", dueWithTime: start + 500 }),
        task("other-child", { parentId: "other-parent", dueWithTime: null }),
        task("broken-parent", { parentId: "unrelated", dueWithTime: start - 100 }),
        task("private-unrelated", { dueWithTime: start - 200 }),
      ],
    };
    assert.ok(Object.hasOwn(replies, path));
    return Response.json({ ok: true, data: replies[path] });
  });
  const { rows, count, todayStr } = await api.list();
  assert.equal(todayStr, "2026-11-21");
  assert.equal(count, 3);
  assert.deepEqual(
    rows?.map(({ id }) => id),
    ["parent", "visible", "other-parent"],
  );
  assert.deepEqual(
    rows?.map((row) => row.outsideChildTime),
    [start + 1000, start + 500, null],
  );
  assert.doesNotMatch(
    JSON.stringify(rows),
    /"title":"(?:outside|done|grandchild|other-child|private)/,
  );
  assert.deepEqual(reads, [
    "/tasks?tagId=TODAY&includeDone=true",
    "/tags",
    "/projects",
    "/status",
    "/tasks?source=active&includeDone=true",
  ]);
});

test("Today estimates unscheduled children and requests history separately", async (t) => {
  const now = +new Date(2026, 10, 22, 12);
  t.mock.timers.enable({ apis: ["Date"], now });
  const day = spWorkday(now, null);
  const reads: string[] = [];
  const responses: Record<string, unknown> = {
    "/tasks?tagId=TODAY&includeDone=true": [
      task("parent", { subTaskIds: ["child"], timeEstimate: 100_000 }),
      task("done", { isDone: true }),
      task("parent", { subTaskIds: ["child"], timeEstimate: 100_000 }),
    ],
    "/tags": [],
    "/projects": [],
    "/status": { todayStr: day.key },
    "/tasks?source=active&includeDone=true": [
      task("child", { parentId: "parent", timeEstimate: 180_000, timeSpent: 60_000 }),
    ],
    "/tasks?source=all&includeDone=true": [
      task("archived", { isDone: true, doneOn: now, timeSpentOnDay: { [day.key]: 60_000 } }),
    ],
  };
  const api = createTaskApi(fixtureSecret, async (url, { method }) => {
    assert.equal(method, "GET");
    const route = url.pathname + url.search;
    reads.push(route);
    assert.ok(Object.hasOwn(responses, route));
    return Response.json({ ok: true, data: responses[route] });
  });
  const { count, plan } = await api.list();
  assert.equal(count, 1);
  assert.deepEqual(plan, {
    scheduled: 2,
    validUntil: day.end,
    estimate: { remainingMs: 120_000, unestimated: 0 },
  });
  assert.ok(reads.every((route) => !route.includes("source=all")));
  await assert.rejects(
    api.stats(() => false),
    DispatchCancelled,
  );
  assert.ok(reads.every((route) => !route.includes("source=all")));
  assert.deepEqual(await api.stats(() => true), {
    validUntil: day.end,
    completed: 1,
    loggedMs: 60_000,
  });
  assert.equal(reads.at(-1), "/tasks?source=all&includeDone=true");
});

test("Today does not bulk read done children already present in the Today response", async () => {
  const start = 1_800_000_000_000;
  const reads: string[] = [];
  const api = createTaskApi(fixtureSecret, async (url) => {
    reads.push(url.pathname + url.search);
    if (url.pathname === "/projects" || url.pathname === "/status") {
      return new Response(null, { status: 503 });
    }
    const data =
      url.pathname === "/tasks"
        ? [
            task("parent", { subTaskIds: ["done"], projectId: "unavailable" }),
            task("done", {
              parentId: "parent",
              isDone: true,
              dueWithTime: start,
              subTaskIds: ["missing"],
            }),
          ]
        : [];
    return Response.json({ ok: true, data });
  });
  const today = await api.list();
  assert.equal(today.todayStr, undefined);
  assert.equal(today.rows?.[0]?.outsideChildTime, start);
  assert.equal(today.rows?.[0]?.meta, undefined);
  assert.equal(
    reads.some((path) => path.includes("source=active")),
    false,
  );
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
        data:
          url.pathname === "/tasks/task_A-1"
            ? {
                id: "task_A-1",
                isDone: init.method === "PATCH",
                doneOn: init.method === "PATCH" ? 100 : null,
              }
            : url.pathname === "/task-control/current"
              ? null
              : [],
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
      ["GET", "/projects"],
      ["GET", "/status"],
      ["GET", "/task-control/current"],
      ["POST", "/tasks/task_A-1/start"],
      ["GET", "/tasks/task_A-1?source=active"],
      ["PATCH", "/tasks/task_A-1"],
      ["POST", "/task-control/stop"],
    ],
  );
  const patch = calls.find((call) => call.method === "PATCH");
  assert.equal(patch?.body, '{"isDone":true}');
  assert.equal(patch?.auth, "Bearer second-fixture");
});

test("completion accepts direct, wrapped and partial acknowledgements, with at most one marker read", async () => {
  const done = { id: "leaf", isDone: true, doneOn: 42 };
  for (const [ack, after, result, reads] of [
    [done, null, 42, 1],
    [{ task: done }, null, 42, 1],
    [{ id: "leaf" }, { task: done }, 42, 2],
    [new Response(null, { status: 204 }), done, 42, 2],
    [{ id: "leaf" }, { ...done, doneOn: null }, null, 2],
    [{ doneOn: 41 }, done, null, 2],
    [null, { ...done, id: "changed" }, null, 2],
    [null, new Response(null, { status: 503 }), null, 2],
    [{ ...done, wontDoOn: 42 }, null, null, 1],
    [{ ...done, doneOn: 40 }, null, null, 1],
  ] as const) {
    let count = 0,
      writes = 0;
    const api = createTaskApi(fixtureSecret, async (_url, { method }) => {
      const reply =
        method === "PATCH"
          ? (++writes, ack)
          : ++count === 1
            ? { ...done, isDone: false, doneOn: 40 }
            : after;
      return reply instanceof Response ? reply : Response.json({ ok: true, data: reply });
    });
    assert.equal(await api.done("leaf"), result);
    assert.equal(writes, 1);
    assert.equal(count, reads);
  }
});

test("undo refuses changed, discarded, reopened, unidentifiable or archived completions without writing", async () => {
  const done = { id: "leaf", isDone: true, doneOn: 42 };
  for (const before of [
    { ...done, doneOn: 43 },
    { ...done, wontDoOn: 42 },
    { ...done, isDone: false },
    { ...done, id: "other" },
    { ...done, doneOn: undefined },
    null,
    new Response(null, { status: 404 }),
  ]) {
    const calls: string[] = [];
    const api = createTaskApi(fixtureSecret, async (url, { method }) => {
      calls.push(`${method} ${url.pathname}${url.search}`);
      return before instanceof Response ? before : Response.json({ ok: true, data: before });
    });
    assert.equal(await api.undoDone("leaf", 42, () => true), "conflict");
    assert.deepEqual(calls, ["GET /tasks/leaf?source=active"]);
  }
});

test("completion refuses a stale Today row that was already finished upstream", async () => {
  const calls: string[] = [];
  const api = createTaskApi(fixtureSecret, async (_url, { method }) => {
    calls.push(method);
    return Response.json({ ok: true, data: { id: "leaf", isDone: true, doneOn: 42 } });
  });
  await assert.rejects(api.done("leaf"), { uncertain: false });
  assert.deepEqual(calls, ["GET"]);
});

test("undo rechecks authorization after preflight and verifies the actual active-task readback", async () => {
  for (const scenario of [
    "expired",
    "missing",
    "unchanged",
    "unavailable",
    "wrong-ack",
    "archived",
  ]) {
    let calls = 0,
      writes = 0;
    const done = { id: "leaf", isDone: true, doneOn: 42 };
    const api = createTaskApi(fixtureSecret, async (_url, { method, body }) => {
      calls++;
      if (method === "PATCH") {
        writes++;
        assert.deepEqual(JSON.parse(body!), { isDone: false });
        if (scenario === "wrong-ack") return Response.json({ ok: true, data: { id: "other" } });
        if (scenario === "archived") return new Response(null, { status: 404 });
        return Response.json({ ok: true });
      }
      if (calls === 3 && scenario === "wrong-ack")
        return Response.json({ ok: true, data: { ...done, isDone: false } });
      if (calls === 3 && scenario === "unavailable") return new Response(null, { status: 503 });
      return Response.json({ ok: true, data: calls === 3 && scenario === "missing" ? null : done });
    });
    const pending = api.undoDone("leaf", 42, () => scenario !== "expired" || !calls);
    if (scenario === "expired") await assert.rejects(pending, DispatchCancelled);
    else assert.equal(await pending, scenario === "archived" ? "conflict" : "unverified");
    assert.equal(writes, scenario === "expired" ? 0 : 1);
  }
});

const todayStr = "2026-11-21";
const scheduledAt = 1_800_000_000_000;
const snoozedAt = scheduledAt + 15 * 60_000;
const scheduleTask = task("leaf", {
  isDone: false,
  dueWithTime: scheduledAt,
  dueDay: "2026-11-20",
  deadlineWithTime: scheduledAt + 86_400_000,
  deadlineRemindAt: scheduledAt + 86_300_000,
});

test("SP schedule writes send only the exact start-time change and confirm its acknowledgement", async () => {
  for (const target of [snoozedAt, null]) {
    const calls: string[] = [];
    const api = createTaskApi(fixtureSecret, async (url, { method, headers, body }) => {
      const call = `${method} ${url.pathname}${url.search}`;
      calls.push(call);
      let data: unknown;
      if (call === "GET /tasks/leaf?source=active") data = scheduleTask;
      else if (call === "GET /status") data = { todayStr, currentTaskId: "another-task" };
      else {
        assert.equal(call, "PATCH /tasks/leaf");
        assert.equal(headers["Content-Type"], "application/json");
        assert.equal(
          body,
          target === null
            ? '{"dueWithTime":null,"dueDay":"2026-11-21"}'
            : `{"dueWithTime":${snoozedAt}}`,
        );
        data = {
          ...scheduleTask,
          ...(target === null ? { dueDay: todayStr } : {}),
          dueWithTime: target,
        };
      }
      return Response.json({ ok: true, data });
    });
    assert.deepEqual(await api.updateSchedule("leaf", scheduledAt, todayStr, target), {
      scheduledAt: target,
      when: target === null ? "" : fmtTime(new Date(target)),
    });
    assert.deepEqual(calls, ["GET /tasks/leaf?source=active", "GET /status", "PATCH /tasks/leaf"]);
  }
});

test("SP schedule preflight rejects changed, missing, completed, tracking, or cross-day tasks without writing", async () => {
  const currentStatus = { todayStr };
  for (const [current, status] of [
    [scheduleTask, { todayStr: "2026-11-22" }],
    [scheduleTask, { todayStr: "2026-02-29" }],
    [scheduleTask, null],
    [scheduleTask, { todayStr, currentTaskId: "leaf" }],
    [scheduleTask, { todayStr, currentTask: { id: "leaf" } }],
    [scheduleTask, { todayStr, trackingOnOtherDevice: { taskId: "leaf" } }],
    [{ ...scheduleTask, isDone: true }, currentStatus],
    [{ ...scheduleTask, dueWithTime: scheduledAt - 1 }, currentStatus],
    [{ ...scheduleTask, id: "other" }, currentStatus],
    [null, currentStatus],
    [new Response(null, { status: 404 }), currentStatus],
  ]) {
    let writes = 0;
    const api = createTaskApi(fixtureSecret, async (url, { method }) => {
      if (method !== "GET") writes++;
      if (url.pathname === "/status") return Response.json({ ok: true, data: status });
      if (current instanceof Response) return current;
      return Response.json({ ok: true, data: current });
    });
    assert.equal(await api.updateSchedule("leaf", scheduledAt, todayStr, snoozedAt), "conflict");
    assert.equal(writes, 0);
  }
});

test("SP treats unconfirmed schedule acknowledgements as ambiguous and never replays the write", async () => {
  for (const [target, acknowledgement] of [
    [snoozedAt, null],
    [snoozedAt, { ...scheduleTask, dueWithTime: snoozedAt, id: "other" }],
    [snoozedAt, scheduleTask],
    [snoozedAt, { ...scheduleTask, dueWithTime: snoozedAt, deadlineWithTime: null }],
    [snoozedAt, { ...scheduleTask, dueWithTime: snoozedAt, deadlineRemindAt: 0 }],
    [null, { ...scheduleTask, dueWithTime: null }],
    [null, { ...scheduleTask, dueDay: todayStr }],
    [null, new Response(null, { status: 503 })],
  ] as const) {
    let writes = 0;
    const api = createTaskApi(fixtureSecret, async (url, { method }) => {
      if (method === "PATCH") {
        writes++;
        if (acknowledgement instanceof Response) return acknowledgement;
        return Response.json({ ok: true, data: acknowledgement });
      }
      return Response.json({
        ok: true,
        data: url.pathname === "/status" ? { todayStr } : scheduleTask,
      });
    });
    await assert.rejects(api.updateSchedule("leaf", scheduledAt, todayStr, target), {
      uncertain: true,
    });
    assert.equal(writes, 1);
  }
});

test("SP schedule guards recheck between preflight reads and after write credentials resolve", async () => {
  for (const cancelAfter of ["task", "status"] as const) {
    let allow = true;
    let preflightComplete = false;
    let unblock!: () => void;
    let writeCredentialsStarted!: () => void;
    const blockCredentials = new Promise<void>((resolve) => (unblock = resolve));
    const writeCredentials = new Promise<void>((resolve) => (writeCredentialsStarted = resolve));
    const calls: string[] = [];
    const api = createTaskApi(
      async (key) => {
        if (preflightComplete) {
          writeCredentialsStarted();
          await blockCredentials;
        }
        return fixtureSecret(key);
      },
      async (url, { method }) => {
        calls.push(`${method} ${url.pathname}`);
        if (url.pathname === "/status") preflightComplete = true;
        else if (cancelAfter === "task") allow = false;
        return Response.json({ ok: true, data: preflightComplete ? { todayStr } : scheduleTask });
      },
    );
    const pending = api.updateSchedule("leaf", scheduledAt, todayStr, snoozedAt, () => allow);
    if (cancelAfter === "status") {
      await writeCredentials;
      allow = false;
      unblock();
    }
    await assert.rejects(pending, DispatchCancelled);
    assert.deepEqual(
      calls,
      cancelAfter === "task" ? ["GET /tasks/leaf"] : ["GET /tasks/leaf", "GET /status"],
    );
  }
});

test("invalid schedule timestamps cannot reach SP", async () => {
  assert.equal(validScheduledAt(8.64e15), true);
  const api = createTaskApi(fixtureSecret, async () => assert.fail("Unexpected SP request"));
  for (const time of [0, -1, 1.1, Number.NaN, Infinity, 8.64e15 + 1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validScheduledAt(time), false);
    await assert.rejects(api.updateSchedule("leaf", time, todayStr, snoozedAt), {
      uncertain: false,
    });
    await assert.rejects(api.updateSchedule("leaf", scheduledAt, todayStr, time), {
      uncertain: false,
    });
  }
  assert.equal(await api.updateSchedule("leaf", scheduledAt, "2026-11-31", null), "conflict");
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

test("SP start, stop and addTime recheck authorization after the asynchronous credential lookup", async () => {
  for (const action of ["start", "stop", "add"] as const) {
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
      action === "start"
        ? api.start("leaf", guard)
        : action === "stop"
          ? api.stop(guard)
          : api.addTime("leaf", "2026-11-21", 1, guard);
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
