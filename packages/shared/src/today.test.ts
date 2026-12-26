import assert from "node:assert/strict";
import { test } from "node:test";
import {
  focusReadout,
  taskEffortLabel,
  taskReminder,
  todayLists,
  todaySummaryReadout,
} from "./today.ts";
import type { TodayState, TodayStatsState, TodayTask } from "./types.ts";

const now = 1_800_000_000_000;
const minute = 60_000;
const task = (id: string, minutes: number | null, extra?: Partial<TodayTask>): TodayTask => ({
  id,
  title: id,
  depth: 0,
  when: minutes === null ? "" : "14:00",
  effort: "0m/—",
  scheduledAt: minutes === null ? null : now + minutes * minute,
  ...extra,
});
const ids = (rows: TodayTask[]) => rows.map((row) => row.id);
const childOf = (parentId: string) => ({ parentId, depth: 1 });

test("task effort shows minutes, hours, overruns and missing estimates compactly", () => {
  const m = 60_000;
  assert.equal(taskEffortLabel(20 * m, 60 * m), "20m/1h");
  assert.equal(taskEffortLabel(90 * m, 45 * m), "1h30m/45m");
  assert.equal(taskEffortLabel(0, 0), "0m/—");
  assert.equal(taskEffortLabel(999, null), "<1m/—");
  assert.equal(taskEffortLabel(undefined, 60 * m), "—/1h");
  assert.equal(taskEffortLabel(-1, Infinity), "—/—");
});

test("the summary distinguishes zeros, unestimated work, and expired numbers", () => {
  const health = { ok: true, stale: false, fetchedAt: "12:00", error: null };
  const validUntil = now + minute;
  const today: TodayState = {
    ...health,
    count: 2,
    rows: [],
    plan: { scheduled: 3, validUntil, estimate: { remainingMs: 0, unestimated: 2 } },
  };
  const history: TodayStatsState = {
    ...health,
    stale: true,
    stats: { completed: 0, loggedMs: 0, validUntil },
  };
  const values = todaySummaryReadout(today, history, now);
  assert.deepEqual(
    values.map(({ value }) => value),
    ["2", "0m", "—"],
  );
  assert.deepEqual(
    values.map(({ stale }) => stale),
    [false, true, false],
  );
  assert.equal(values[0].detail, "/ 3 项");
  assert.equal(values[2].detail, "2 项未估时");
  assert.ok(
    todaySummaryReadout(today, history, validUntil).every(
      ({ value, stale }) => value === "—" && !stale,
    ),
  );
});

test("main preserves manual order and a carried parent can appear in both lists", () => {
  const rows = [
    task("manual-first", null, { sourceRank: 9 }),
    task("carried", null, { childIds: ["second", "third", "absent"] }),
    task("second", 20, childOf("carried")),
    task("third", null, childOf("carried")),
    task("boundary", 0, { childIds: ["unscheduled-child"] }),
    task("unscheduled-child", null, childOf("boundary")),
    task("manual-last", -1, { sourceRank: 0 }),
  ];
  const { main, later } = todayLists(rows, null, now);
  assert.deepEqual(ids(main), ["manual-first", "carried", "second", "third", "manual-last"]);
  assert.deepEqual(ids(later), ["boundary", "unscheduled-child", "carried", "second", "third"]);
  assert.deepEqual(ids(todayLists(rows, null, now + 1).main), ids(rows));
});

test("recent starts lift visible branches without reordering Later or the source rows", () => {
  const rows = [
    task("untouched", null),
    task("other", null),
    task("parent", null),
    task("sibling", 15, childOf("parent")),
    task("child", null, childOf("parent")),
    task("grandchild", null, childOf("child")),
    task("orphan", null, childOf("missing-parent")),
    task("later-only", 1),
  ];
  const manual = todayLists(rows, null, now);
  const recent = ["absent", "later-only", "grandchild", "other", "sibling", "grandchild"];
  const ranked = todayLists(rows, null, now, recent);
  assert.deepEqual(ids(ranked.main), [
    "parent",
    "child",
    "grandchild",
    "sibling",
    "other",
    "untouched",
    "orphan",
  ]);
  assert.deepEqual(ranked.later, manual.later);
  assert.deepEqual(todayLists(rows, null, now), manual);
  assert.deepEqual(ids(todayLists(rows, null, now, ["orphan"]).main), [
    "orphan",
    ...ids(manual.main).filter((id) => id !== "orphan"),
  ]);
});

test("later sorts by earliest own or immediate child time, then bucket and upstream order", () => {
  const rows = [
    task("scheduled-last", 12, { sourceRank: 9 }),
    task("orphan", 12, { ...childOf("absent"), sourceRank: 0 }),
    task("carried", null, { sourceRank: 1, childIds: ["carry-child"] }),
    task("carry-child", 12, childOf("carried")),
    task("scheduled-first", 12, { sourceRank: 8 }),
    task("outside-only", null, { outsideChildTime: now + 3 * minute }),
    task("outside-sorts", 55, { outsideChildTime: now - minute }),
    task("past-child-sorts", 60, { childIds: ["past", "future"] }),
    task("future", 14, childOf("past-child-sorts")),
    task("past", -2, childOf("past-child-sorts")),
  ];
  const { later } = todayLists(rows, null, now);
  assert.deepEqual(ids(later), [
    "past-child-sorts",
    "past",
    "future",
    "outside-sorts",
    "scheduled-first",
    "scheduled-last",
    "carried",
    "carry-child",
    "orphan",
  ]);
  assert.deepEqual(
    later.map(({ depth }) => depth),
    [0, 1, 1, 0, 0, 0, 0, 1, 0],
  );
  assert.equal(rows[1].depth, 1);
});

test("tracking pins the task and parent in main and excludes only the relevant Later candidates", () => {
  const rows = [
    task("parent", 15, { childIds: ["tracked-child", "sibling", "outside"] }),
    task("tracked-child", 20, childOf("parent")),
    task("sibling", 21, childOf("parent")),
    task("other", 22),
  ];
  for (const current of [rows[1], { id: "outside", title: "outside", parentId: "parent" }]) {
    const lists = todayLists(rows, current, now);
    assert.deepEqual(ids(lists.main), ["parent", "tracked-child", "sibling"]);
    assert.deepEqual(
      ids(lists.later),
      current.id === "outside" ? ["tracked-child", "sibling", "other"] : ["sibling", "other"],
    );
    assert.equal(lists.later[0].depth, 0);
  }
  const trackingParent = todayLists(rows, rows[0], now);
  assert.deepEqual(ids(trackingParent.main), ["parent", "tracked-child", "sibling"]);
  assert.deepEqual(ids(trackingParent.later), ["other"]);
});

test("reminders include the ten-minute and due boundaries and last past the start time", () => {
  const start = task("start", 10);
  assert.equal(taskReminder([start], null, now - 1), null);
  assert.deepEqual(taskReminder([start], null, now), {
    task: start,
    scheduledAt: now + 10 * minute,
    due: false,
    label: "10 分钟后 · 14:00 start",
    others: 0,
  });
  assert.equal(taskReminder([start], null, now + 10 * minute - 1)?.label, "1 分钟后 · 14:00 start");
  assert.equal(taskReminder([start], null, now + 10 * minute)?.due, true);
  assert.equal(taskReminder([start], null, now + 60 * minute)?.label, "14:00 start");
});

test("reminders prioritize the earliest due item, retain ties and count only actionable others", () => {
  const rows = [
    task("soon", 1),
    task("tracked", -20),
    task("started-and-paused", -15, { reminderSuppressed: "started" }),
    task("due", 0),
    task("overdue", -5),
    task("tied", -5),
    task("too-far", 11),
    task("no-time", null),
    task("snoozed", 2, { reminderSuppressed: "until-due" }),
  ];
  const reminder = taskReminder(rows, "tracked", now);
  assert.equal(reminder?.task.id, "overdue");
  assert.equal(reminder?.due, true);
  assert.equal(reminder?.others, 3);
});

test("a snoozed task is silent for all fifteen minutes and a started task stays silent", () => {
  const snoozed = task("snoozed", 15, { reminderSuppressed: "until-due" });
  const started = task("paused", 15, { reminderSuppressed: "started" });
  const rows = [snoozed, started];
  assert.equal(taskReminder(rows, null, now + 5 * minute), null);
  assert.equal(taskReminder(rows, null, now + 15 * minute - 1), null);
  assert.equal(taskReminder(rows, null, now + 15 * minute)?.task.id, "snoozed");
  assert.equal(taskReminder([started], null, now + 16 * minute), null);
});

test("focus and break targets remind without capping elapsed time", () => {
  const work = { phase: "work" as const, startedAt: now, endsAt: now + 25 * 60_000 };
  assert.deepEqual(focusReadout(work, work.endsAt - 1), {
    elapsed: 24,
    target: 25,
    label: "已专注",
    advice: null,
  });
  const waiting = { ...work, waitingSince: work.endsAt - 1 };
  assert.deepEqual(focusReadout(waiting, work.endsAt + minute), {
    elapsed: 24,
    target: 25,
    label: "已专注",
    advice: null,
  });
  assert.equal(focusReadout(work, work.endsAt).advice, "建议休息");
  assert.equal(focusReadout(work, now + 27 * 60_000).elapsed, 27);
  const rest = { phase: "break" as const, startedAt: now, endsAt: now + 5 * 60_000 };
  assert.equal(focusReadout(rest, rest.endsAt - 1).advice, null);
  assert.equal(focusReadout(rest, rest.endsAt).advice, "可以开始下一轮");
});
