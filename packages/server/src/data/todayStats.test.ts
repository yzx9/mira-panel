import assert from "node:assert/strict";
import { test } from "node:test";
import { aggregateTodayStats, estimateRemaining, spWorkday } from "./todayStats.ts";

const minute = 60_000;

function row(id: string, data: Record<string, unknown> = {}) {
  return { id, subTaskIds: [], timeSpent: 0, timeSpentOnDay: {}, ...data };
}

test("SP workdays follow the local date and configured rollover", () => {
  const midnight = +new Date(2026, 10, 22);
  const rollover = midnight + 240 * minute;
  const before = spWorkday(rollover - 1, "04:00");
  const after = spWorkday(rollover, "04:00");
  assert.equal(before.key, "2026-11-21");
  assert.equal(before.end, after.start);
  assert.equal(after.start, rollover);
  assert.equal(after.key, "2026-11-22");
  assert.equal(spWorkday(midnight, null).start, midnight);
  assert.throws(() => spWorkday(rollover, "25:00"), /换日时间无效/);
});

test("daily totals include unscheduled and archived work, once per task ID", () => {
  const day = spWorkday(+new Date(2026, 10, 22, 12), null);
  const { key, start, end } = day;
  const tasks = [
    row("parent", { subTaskIds: ["child"], timeSpentOnDay: { [key]: 50 * minute } }),
    row("child", { timeSpentOnDay: { [key]: 50 * minute } }),
    row("archived", { isDone: true, doneOn: start, timeSpentOnDay: { [key]: 15 * minute } }),
    row("no-schedule", { isDone: true, doneOn: end - 1 }),
    row("discarded", { isDone: true, doneOn: start, wontDoOn: start }),
    row("reopened", { isDone: false, doneOn: start }),
    row("past", { isDone: true, doneOn: start - 1, timeSpentOnDay: { "2026-11-21": 45 * minute } }),
    row("next", { isDone: true, doneOn: end }),
    row("child", { timeSpentOnDay: { [key]: 75 * minute } }),
  ];
  assert.deepEqual(aggregateTodayStats(tasks, day), {
    validUntil: end,
    completed: 2,
    loggedMs: 65 * minute,
  });
});

test("empty history is a true zero while invalid or missing ledgers are unknown", () => {
  const day = spWorkday(+new Date(2026, 10, 22, 12), null);
  assert.deepEqual(aggregateTodayStats([], day), {
    validUntil: day.end,
    completed: 0,
    loggedMs: 0,
  });
  assert.equal(
    aggregateTodayStats([row("bad", { timeSpentOnDay: { [day.key]: -1 } })], day).loggedMs,
    null,
  );
  assert.equal(
    aggregateTodayStats([row("no-ledger", { timeSpent: minute, timeSpentOnDay: null })], day)
      .loggedMs,
    null,
  );
  assert.throws(() => aggregateTodayStats([null], day), /无法识别的任务历史/);
});

test("remaining estimate counts children once, skips completed work, and flags unknowns", () => {
  const rows = [
    row("parent", {
      subTaskIds: ["child", "done", "unestimated", "missing"],
      timeEstimate: 9_999_999,
    }),
    row("child", { timeEstimate: 40 * minute, timeSpent: 10 * minute }),
    row("done", { isDone: true, timeEstimate: 60 * minute }),
    row("unestimated", { timeEstimate: 0 }),
    row("over", { timeEstimate: 5 * minute, timeSpent: 15 * minute }),
  ];
  const tasks = new Map(rows.map((task) => [task.id, task]));
  assert.deepEqual(estimateRemaining(tasks, ["child", "parent", "over"]), {
    remainingMs: 30 * minute,
    unestimated: 2,
  });
  assert.deepEqual(estimateRemaining(tasks, ["over"]), { remainingMs: 0, unestimated: 0 });
});
