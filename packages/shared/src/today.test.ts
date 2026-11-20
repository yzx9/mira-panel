import assert from "node:assert/strict";
import { test } from "node:test";
import { focusReadout, upcomingTask } from "./today.ts";

const now = 1_800_000_000_000;
const task = (id: string, minutes: number) => ({
  id,
  title: id,
  depth: 0,
  when: "14:00",
  scheduledAt: now + minutes * 60_000,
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

test("clock readout clamps elapsed minutes to the authoritative deadline", () => {
  const focus = { phase: "work" as const, startedAt: now, endsAt: now + 25 * 60_000 };
  assert.deepEqual(focusReadout(focus, now + 9 * 60_000 + 59_999), {
    elapsed: 9,
    target: 25,
    label: "已专注",
  });
  assert.equal(focusReadout(focus, now + 30 * 60_000).elapsed, 25);
});
