import assert from "node:assert/strict";
import { EventEmitter, on } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PRESENCE_RENEW_MS } from "@mira-panel/shared";
import { createNotifier } from "../../companion/src/notifier.ts";
import { createRemotePresence } from "../../companion/src/remote.ts";
import {
  parseObservation,
  watchScreen,
  type ScreenObservation,
} from "../../companion/src/watcher.ts";
import { prepareLocalController } from "./controller.ts";
import type { LockModule, PresenceObservation } from "./lock.ts";

function fakeLock() {
  const observations: PresenceObservation[] = [];
  let change: ((locked: boolean) => void) | undefined;
  const lock = {
    isLocked: () => true,
    presenceGeneration: () => "current",
    onChange(fn) {
      change = fn;
      return () => {
        change = undefined;
      };
    },
    async observePresence(observation, goodbye) {
      observations.push(observation);
      if (observation.kind === "edge" && observation.state === "locked") await goodbye?.();
    },
  } satisfies Pick<LockModule, "isLocked" | "onChange" | "observePresence" | "presenceGeneration">;
  return { lock, observations, change: (locked: boolean) => change?.(locked) };
}

test("non-Darwin and disabled previews do not start a watcher or touch persisted leases", async () => {
  const { lock, observations } = fakeLock();
  assert.equal(
    await prepareLocalController(lock, { platform: "linux", config: () => assert.fail() }),
    null,
  );
  assert.equal(
    await prepareLocalController(lock, { platform: "darwin", config: async () => "0" }),
    null,
  );
  assert.deepEqual(observations, []);
});

test("local Darwin clears restored controller presence before app boot, then observes without HTTP", async () => {
  const { lock, observations, change } = fakeLock();
  let stopped = 0,
    requests = 0,
    leaves = 0;
  const notifications: string[] = [];
  let deliver!: (observation: ScreenObservation) => void;
  const start = await prepareLocalController(lock, {
    platform: "darwin",
    config: async () => null,
    watch(fn, helper) {
      assert.equal(helper, undefined); // stand-alone npm start takes the Swift source fallback
      deliver = fn;
      return {
        stop: () => {
          stopped++;
        },
        sample: () => {
          requests++;
        },
      };
    },
    notifier: () => createNotifier((body) => notifications.push(body)),
  });
  assert.deepEqual(observations, [{ kind: "snapshot", state: "unknown" }]);
  const controller = start!({
    hub: { peek: () => null },
    focus: {
      leave: async () => {
        leaves++;
      },
    },
  });
  const reading = { kind: "edge", state: "locked", observedAt: 400 } as const;
  deliver(reading);
  assert.deepEqual(observations.at(-1), { ...reading, generation: "current" });
  assert.equal(leaves, 1);
  change(true);
  change(false);
  change(false);
  change(true);
  controller.sample();
  controller.sample();
  assert.equal(requests, 1);
  controller.stop();
  change(false);
  assert.deepEqual(notifications, ["面板已解锁", "面板已锁定"]);
  assert.equal(stopped, 1);
});

test("muting Darwin notifications keeps the independent screen reporter active", async () => {
  const { lock, observations } = fakeLock();
  const start = await prepareLocalController(lock, {
    platform: "darwin",
    config: async (name) => (name === "PANEL_NOTIFICATIONS" ? "0" : null),
    notifier: () => assert.fail("muted"),
    watch(observe) {
      return {
        sample: () => observe({ kind: "snapshot", state: "locked", observedAt: 15 }),
        stop() {},
      };
    },
  });
  const controller = start!({
    hub: { peek: () => null },
    focus: { leave: () => assert.fail("not a goodbye") },
  });
  controller.sample();
  assert.equal(observations.at(-1)?.state, "locked");
  controller.stop();
});

test("the line protocol rejects stale or malformed evidence, and never upgrades levels to edges", () => {
  assert.equal(parseObservation("edge unlocked 200", 20000), null);
  assert.equal(parseObservation("edge unlocked 201", 200), null);
  assert.equal(parseObservation("unlocked", 200), null);
  assert.equal(parseObservation("edge unknown 200", 200), null);
  assert.deepEqual(parseObservation("snapshot unknown 200", 200), {
    kind: "snapshot",
    state: "unknown",
    observedAt: 200,
  });
});

test(
  "renewal asks the helper for a fresh level; helper exit revokes evidence until a new process samples",
  { timeout: 10000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "mira-screen-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const helper = join(dir, "helper.cjs");
    await writeFile(
      helper,
      `#!${process.execPath}\nconst fs = require('node:fs');
const marker = __filename + '.restarted';
console.log('snapshot', fs.existsSync(marker) ? 'locked' : 'unlocked', Date.now());
process.stdin.once('data', () => { fs.writeFileSync(marker, ''); process.stdout.write('snapshot locked ' + Date.now() + '\\n', () => process.exit(0)); });`,
      { mode: 0o700 },
    );
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const events = new EventEmitter();
    const levels = on(events, "reading");
    const watcher = watchScreen(({ state }) => events.emit("reading", state), helper);
    t.after(() => watcher.stop());
    assert.deepEqual((await levels.next()).value, ["unlocked"]);
    t.mock.timers.tick(PRESENCE_RENEW_MS);
    // The fake helper's fresh reply differs from the startup value.
    assert.deepEqual((await levels.next()).value, ["locked"]);
    assert.deepEqual((await levels.next()).value, ["unknown"]);
    t.mock.timers.tick(1000);
    assert.deepEqual((await levels.next()).value, ["locked"]);
  },
);

test("remote generation changes trigger a new read, never a replay of queued events", async () => {
  const calls: Array<{ kind: string; generation?: string }> = [];
  let gen = "one",
    samples = 0,
    now = 100;
  const transport = createRemotePresence(
    async (report) => {
      calls.push(report);
      return gen;
    },
    () => {
      samples++;
    },
    () => now,
  );
  const edge = () => ({ kind: "edge", state: "unlocked", observedAt: ++now }) as const;
  await transport.connect();
  assert.equal(samples, 1);
  gen = "two";
  void transport.observe(edge()); // racing a kiosk manual lock
  await transport.observe(edge()); // already captured with the old generation
  assert.deepEqual(
    calls.map((c) => c.generation),
    [undefined, "one"],
  );
  assert.equal(samples, 2);
  await transport.observe({ kind: "snapshot", state: "unlocked", observedAt: ++now });
  assert.deepEqual(calls.at(-1), { kind: "snapshot", present: true, generation: "two" });
  void transport.observe(edge());
  transport.disconnect();
  await transport.observe(edge()); // no remote effects while disconnected
  assert.equal(calls.length, 3);
  await transport.connect();
  assert.equal(calls.at(-1)?.kind, "handshake");
  assert.equal(samples, 3);
});

test("remote loss drops queued grants; uncertain HTTP delivery requires a fresh generation", async () => {
  let now = 100;
  let fail = false;
  const sent: object[] = [];
  const transport = createRemotePresence(
    async (report) => {
      sent.push(report);
      return fail ? null : "active";
    },
    () => {},
    () => now,
  );
  await transport.connect();
  void transport.observe({ kind: "snapshot", state: "unlocked", observedAt: ++now });
  await transport.observe({ kind: "snapshot", state: "unknown", observedAt: ++now });
  assert.deepEqual(sent, [
    { kind: "handshake", reset: true },
    { kind: "snapshot", present: false, generation: "active" },
  ]);
  fail = true;
  await transport.observe({ kind: "edge", state: "locked", observedAt: ++now });
  fail = false;
  await transport.observe({ kind: "edge", state: "unlocked", observedAt: ++now });
  assert.deepEqual(sent.at(-1), { kind: "handshake", reset: true });
  assert.equal(sent.length, 4);
});
