import assert from "node:assert/strict";
import { test } from "node:test";
import { focusReadout, taskEffortLabel, upcomingTask } from "./today.ts";

const now = 1_800_000_000_000;
const task = (id: string, minutes: number) => ({
  id,
  title: id,
  depth: 0,
  when: "14:00",
  effort: "0m/—",
  scheduledAt: now + minutes * 60_000,
});

test("task effort shows minutes, hours, overruns and missing estimates compactly", () => {
  const m = 60_000;
  assert.equal(taskEffortLabel(20 * m, 60 * m), "20m/1h");
  assert.equal(taskEffortLabel(90 * m, 45 * m), "1h30m/45m");
  assert.equal(taskEffortLabel(0, 0), "0m/—");
  assert.equal(taskEffortLabel(999, null), "<1m/—");
  assert.equal(taskEffortLabel(undefined, 60 * m), "—/1h");
  assert.equal(taskEffortLabel(-1, Infinity), "—/—");
});

test("upcoming task window is exclusive at start and inclusive at ten minutes", () => {
  assert.equal(upcomingTask([task("now", 0), task("later", 11)], null, now), null);
  assert.equal(upcomingTask([task("boundary", 10)], null, now)?.task.id, "boundary");
  assert.equal(
    upcomingTask(
      [task("later", 9), task("current", 1), task("soon", 2), task("tied", 2)],
      "current",
      now,
    )?.task.id,
    "soon",
  );
});

test("focus and break targets remind without capping elapsed time", () => {
  const work = { phase: "work" as const, startedAt: now, endsAt: now + 25 * 60_000 };
  assert.deepEqual(focusReadout(work, work.endsAt - 1), {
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
