// Lock module tests: the pure ladder/prune helpers, the lease lifecycle
// (issue -> expire -> transition), persistence across module instances, PIN
// verification and the backoff ladder's wall-clock effect. Real timers with
// tiny injected constants, same style as hub.test.ts.

import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  backoffDelayMs,
  createLock,
  defaultLeasesFile,
  pruneLeases,
  type LockModule,
} from "./lock.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  ms = 1000,
  what = "condition",
): Promise<void> {
  const start = Date.now();
  while (!(await cond())) {
    if (Date.now() - start > ms) throw new Error(`waitFor timeout: ${what}`);
    await sleep(5);
  }
}

async function tmpFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "mira-lock-"));
  return join(dir, "leases.json");
}

/** A lock bound to a temp file, tiny lease/backoff, controllable PIN and
 *  controller key. The arrays are the read sequences (one entry per read: warm +
 *  each attempt); null entries model "not configured yet". */
async function testLock(
  pins: (string | null)[] | null,
  leaseMs = 40,
  presence: { key: string | null; leaseMs?: number } = { key: null },
): Promise<{ lock: LockModule; file: string }> {
  const file = await tmpFile();
  let reads = 0;
  const lock = await createLock({
    file,
    leaseMs,
    presenceLeaseMs: presence.leaseMs ?? 30,
    backoffBaseMs: 5,
    backoffResetMs: 1000,
    readPin: async () => {
      reads += 1;
      return pins ? (pins[Math.min(reads - 1, pins.length - 1)] ?? null) : null;
    },
    readControllerKey: async () => presence.key,
  });
  return { lock, file };
}

test("backoffDelayMs doubles from the base and caps out", () => {
  assert.equal(backoffDelayMs(0), 0);
  assert.equal(backoffDelayMs(-3), 0);
  assert.equal(backoffDelayMs(1, 400, 600_000), 400);
  assert.equal(backoffDelayMs(2, 400, 600_000), 800);
  assert.equal(backoffDelayMs(3, 400, 600_000), 1600);
  assert.equal(backoffDelayMs(99, 400, 600_000), 600_000);
});

test("pruneLeases keeps the future and drops the past", () => {
  const now = 1000;
  assert.deepEqual(pruneLeases({ a: 999, b: 1000, c: 1001 }, now), { c: 1001 });
  assert.deepEqual(pruneLeases({}, now), {});
});

test("a fresh module is locked until a correct PIN unlocks it", async () => {
  const { lock } = await testLock(["1234"]);
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(await lock.unlockWithPin("0000"), { ok: false, configured: true });
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(await lock.unlockWithPin("1234"), { ok: true });
  assert.equal(lock.isLocked(), false);
});

test("an unconfigured PIN reports configured:false, never unlocks", async () => {
  const { lock } = await testLock(null);
  assert.deepEqual(await lock.unlockWithPin("1234"), { ok: false, configured: false });
  assert.equal(lock.isLocked(), true);
  assert.equal(lock.pinConfigured(), false);
});

test("unlock hooks run at lease issuance before the public broadcast", async () => {
  const { lock } = await testLock(["1234"], 60_000);
  const events: string[] = [];
  let issued!: () => void;
  const inMemory = new Promise<void>((resolve) => {
    issued = resolve;
  });
  lock.onUnlock(() => {
    assert.equal(lock.isLocked(), false);
    events.push("issued");
    issued();
  });
  lock.onChange((locked) => events.push(locked ? "locked" : "broadcast"));
  const pending = lock.unlockWithPin("1234");
  await inMemory;
  assert.deepEqual(events, ["issued"]);
  await pending;
  assert.deepEqual(events, ["issued", "broadcast"]);
});

test("a subscriber joining during a pending grant gets the lock fence before I/O settles", async () => {
  const { lock, file } = await testLock(["1234"], 60_000);
  const grant = lock.observePresence({ kind: "snapshot", state: "unlocked" });
  assert.equal(lock.isLocked(), false);
  const events: boolean[] = [];
  lock.onChange((value) => events.push(value));
  const manual = lock.lockAll();
  assert.deepEqual(events, [true]);
  await Promise.all([grant, manual]);
  assert.deepEqual(events, [true]);
  const restored = await createLock({ file, readPin: async () => null });
  await restored.observePresence({ kind: "snapshot", state: "unlocked" });
  assert.equal(restored.isLocked(), true);
});

test("lease expiry re-locks and notifies; lockAll does the same on demand", async () => {
  const { lock } = await testLock(["1234"], 40);
  const events: boolean[] = [];
  lock.onChange((v) => events.push(v));
  assert.deepEqual(await lock.unlockWithPin("1234"), { ok: true });
  // The timestamp can expire before the event-loop callback broadcasts it.
  await waitFor(() => events.includes(true), 3000, "lease expiry broadcast");
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(events, [false, true]);

  events.length = 0;
  assert.deepEqual(await lock.unlockWithPin("1234"), { ok: true });
  await lock.lockAll();
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(events, [false, true]);
});

test("leases persist across restarts, expired ones do not", async () => {
  const { lock, file } = await testLock(["1234"], 60_000);
  await lock.unlockWithPin("1234");

  // Restart with the same file: still unlocked, lease intact.
  const second = await createLock({
    file,
    leaseMs: 60_000,
    backoffBaseMs: 5,
    readPin: async () => "1234",
  });
  assert.equal(second.isLocked(), false);

  // An expired lease on disk restores locked.
  await writeFile(file, JSON.stringify({ leases: { kiosk: Date.now() - 1 } }));
  const third = await createLock({ file, leaseMs: 60_000, readPin: async () => "1234" });
  assert.equal(third.isLocked(), true);
});

test("the backoff ladder makes bursts pay, success resets it", async () => {
  const { lock } = await testLock(["1234"]);
  // Warm nothing: three wrong PINs cost >= 5+10+20ms with base 5.
  const start = Date.now();
  await lock.unlockWithPin("0");
  await lock.unlockWithPin("0");
  await lock.unlockWithPin("0");
  const burst = Date.now() - start;
  assert.ok(burst >= 30, `burst should pay >=30ms, took ${burst}ms`);

  // Success clears the ladder: the next wrong PIN is cheap again.
  await lock.unlockWithPin("1234");
  const fresh = Date.now();
  await lock.unlockWithPin("0");
  const cheap = Date.now() - fresh;
  assert.ok(cheap < 30, `first failure after success should be cheap, took ${cheap}ms`);
});

test("enrollment and unlock share one PIN slot through secret lookup and the full backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let reads = 0;
  let release!: (pin: string) => void;
  const pending = new Promise<string>((resolve) => {
    release = resolve;
  });
  const lock = await createLock({
    file: await tmpFile(),
    readPin: () => (++reads === 2 ? pending : Promise.resolve("1234")),
    backoffBaseMs: 10,
  });
  const first = lock.verifyPin("wrong");
  const busy = { ok: false, busy: true };
  assert.deepEqual(await lock.unlockWithPin("1234"), busy);
  release("1234");
  await Promise.resolve();
  t.mock.timers.tick(9);
  assert.deepEqual(await lock.unlockWithPin("1234"), busy);
  assert.equal(reads, 2); // Warm-up + the one admitted lookup.
  t.mock.timers.tick(1);
  assert.deepEqual(await first, { ok: false, configured: true });
  const second = lock.unlockWithPin("wrong");
  await Promise.resolve();
  t.mock.timers.tick(19);
  assert.deepEqual(await lock.verifyPin("1234"), busy);
  t.mock.timers.tick(1); // Only the admitted failures count: 10, then 20.
  assert.deepEqual(await second, { ok: false, configured: true });
  assert.deepEqual(await lock.verifyPin("1234"), { ok: true });
  assert.equal(lock.isLocked(), true);
});

test("side-effect-free credential checks leave a manual lock and presence generation intact", async () => {
  const { lock } = await testLock(["1234"], 60_000, { key: "device" });
  await lock.lockAll();
  const generation = lock.presenceGeneration();
  assert.equal(await lock.verifyControllerKey("wrong"), false);
  assert.equal(await lock.verifyControllerKey("device"), true);
  assert.deepEqual(await lock.verifyPin("1234"), { ok: true });
  assert.equal(lock.presenceGeneration(), generation);
  assert.equal(lock.isLocked(), true);
  await lock.setPresence("device", true);
  assert.equal(lock.isLocked(), true);
});

test("a late PIN provisioning unlocks without a restart", async () => {
  // readPin sequence: warm() -> null, attempt 1 -> null, attempt 2 -> the PIN.
  const { lock } = await testLock([null, null, "9999"]);
  assert.deepEqual(await lock.unlockWithPin("9999"), { ok: false, configured: false });
  assert.equal(lock.pinConfigured(), false);
  assert.deepEqual(await lock.unlockWithPin("9999"), { ok: true });
  assert.equal(lock.pinConfigured(), true);
});

test("persistence failure degrades to memory without crashing", async () => {
  // The parent "directory" is a regular file: every persist hits ENOTDIR.
  const dir = await mkdtemp(join(tmpdir(), "mira-lock-ro-"));
  const blocker = join(dir, "blocker");
  await writeFile(blocker, "x");
  const lock = await createLock({
    file: join(blocker, "leases.json"),
    leaseMs: 60_000,
    backoffBaseMs: 1,
    readPin: async () => "1234",
  });
  assert.deepEqual(await lock.unlockWithPin("1234"), { ok: true });
  assert.equal(lock.isLocked(), false);
});

test("persisted file retains the existing lease table", async () => {
  const { lock, file } = await testLock(["1234"], 60_000);
  await lock.unlockWithPin("1234");
  const parsed = JSON.parse(await readFile(file, "utf8")) as { leases: Record<string, number> };
  assert.ok(parsed.leases.kiosk > Date.now());
});

// ------------------------------------------------------------ presence

test("a Darwin cache is private to one boot; a missing boot identity restores nothing", async () => {
  const file = await tmpFile();
  assert.equal(
    defaultLeasesFile("darwin", undefined, dirname(file)),
    join(dirname(file), "Library/Caches/mira-panel/leases.json"),
  );
  assert.equal(
    defaultLeasesFile("linux", dirname(file)),
    join(dirname(file), "mira-panel/leases.json"),
  );
  const open = (bootSession: string | null) =>
    createLock({ file, bootSession, readPin: async () => "1234" });
  const first = await open("boot-a");
  await first.unlockWithPin("1234");
  const second = await open("boot-a");
  assert.equal(second.isLocked(), false);
  for (const boot of ["boot-b", null]) assert.equal((await open(boot)).isLocked(), true);
  await second.lockAll();
  const held = await open("boot-a");
  assert.notEqual(held.presenceGeneration(), second.presenceGeneration());
  await held.observePresence({ kind: "snapshot", state: "unlocked" });
  assert.equal(held.isLocked(), true);
  const fresh = await open("boot-b");
  await fresh.observePresence({ kind: "snapshot", state: "unlocked" });
  assert.equal(fresh.isLocked(), false);
});

test("a fresh local observation reconciles only the controller grant, without a synthetic goodbye", async () => {
  const file = await tmpFile();
  let now = 100;
  const open = () =>
    createLock({ file, now: () => now, presenceLeaseMs: 50, readPin: async () => "1234" });
  const first = await open();
  await first.observePresence({ kind: "snapshot", state: "unlocked" });
  const second = await open();
  const leave = async () => {
    assert.fail("snapshot cannot start the focus grace");
  };
  await second.observePresence({ kind: "snapshot", state: "unknown" }, leave);
  assert.equal(second.isLocked(), true);
  await second.observePresence({ kind: "snapshot", state: "unlocked" }, leave);
  now += 60;
  assert.equal(second.isLocked(), true);
  await second.observePresence({ kind: "snapshot", state: "unlocked" }, leave);
  assert.equal(second.isLocked(), false); // TTL expiry is not a manual hold
  await second.unlockWithPin("1234");
  for (const state of ["locked", "unknown"] as const) {
    await second.observePresence({ kind: "snapshot", state }, leave);
    assert.equal(second.isLocked(), false);
  }
});

test("old local observations cannot arm a hold; a duplicate goodbye cannot revoke a later PIN", async () => {
  const file = await tmpFile();
  let now = 10;
  const lock = await createLock({ file, now: () => now, readPin: async () => "1234" });
  const events: boolean[] = [];
  lock.onChange((v) => events.push(v));
  let departures = 0;
  const edge = (state: "locked" | "unlocked", observedAt: number) =>
    lock.observePresence({ kind: "edge", state, observedAt }, async () => {
      departures++;
    });
  await lock.lockAll(); // explicit lock while already locked
  await edge("locked", now); // timestamp cannot prove it was after manual lock
  await edge("unlocked", ++now);
  assert.equal(lock.isLocked(), true);
  await edge("locked", ++now);
  await edge("unlocked", now - 1); // buffered stale unlock
  assert.equal(lock.isLocked(), true);
  await edge("unlocked", ++now);
  assert.equal(lock.isLocked(), false);
  await edge("locked", ++now);
  await lock.unlockWithPin("1234");
  await edge("locked", ++now); // duplicate of same screen lock
  assert.equal(lock.isLocked(), false);
  assert.deepEqual(events, [false, true, false]);
  assert.equal(departures, 2);
});

test("setPresence verifies the device key: unconfigured and wrong never unlock", async () => {
  const unconfigured = await testLock(["1234"], 60_000, { key: null });
  assert.deepEqual(await unconfigured.lock.setPresence("k", true), {
    ok: false,
    reason: "unconfigured",
  });
  assert.equal(unconfigured.lock.isLocked(), true);

  const locked = await testLock(["1234"], 60_000, { key: "sekret" });
  assert.deepEqual(await locked.lock.setPresence("nope", true), { ok: false, reason: "wrong" });
  assert.equal(locked.lock.isLocked(), true);
  assert.deepEqual(await locked.lock.setPresence("sekret", true), { ok: true });
  assert.equal(locked.lock.isLocked(), false);
});

test("the controller lease renews silently, expires loudly, on its own short clock", async () => {
  const { lock } = await testLock(["1234"], 60_000, { key: "sekret", leaseMs: 30 });
  const events: boolean[] = [];
  lock.onChange((v) => events.push(v));
  assert.deepEqual(await lock.setPresence("sekret", true), { ok: true });
  // Wait on the EVENT, not isLocked(): timestamps go stale a tick before
  // the timer prunes + broadcasts (the timer owns transitions).
  await waitFor(() => events.length >= 2, 2000, "a controller lease expiry");
  assert.deepEqual(events, [false, true]);
});

test("a lapsed controller lease prunes only itself — the kiosk PIN lease runs out its own clock", async () => {
  const { lock } = await testLock(["1234"], 120, { key: "sekret", leaseMs: 30 });
  await lock.setPresence("sekret", true); // controller: 30ms
  await lock.unlockWithPin("1234"); // kiosk: 120ms
  let lockedAt = 0;
  const start = Date.now();
  lock.onChange((v) => {
    if (v) lockedAt = Date.now();
  });
  // A table-wiping lapse would lock at the controller's ~30ms expiry; with
  // prune-only the panel must hold unlocked until the kiosk lease's own
  // 120ms clock runs out. Timer latency only ever delays, never advances,
  // so the >= 100ms floor is safe under parallel test load.
  await waitFor(() => lockedAt > 0, 3000, "the kiosk lease expiring");
  assert.ok(
    lockedAt - start >= 100,
    `locked after ${lockedAt - start}ms — the controller lapse wiped the table`,
  );
  assert.equal(lock.isLocked(), true);
});

test("a lapsed kiosk lease alone leaves the controller presence untouched", async () => {
  const { lock } = await testLock(["1234"], 30, { key: "sekret", leaseMs: 60_000 });
  await lock.unlockWithPin("1234"); // kiosk: 30ms
  await lock.setPresence("sekret", true); // controller: an hour
  await sleep(80); // the kiosk expiry fires; the controller lease must survive it
  assert.equal(lock.isLocked(), false);
});

test("present:false is the goodbye: every lease clears, even a fresh PIN's", async () => {
  const { lock } = await testLock(["1234"], 60_000, { key: "sekret" });
  await lock.unlockWithPin("1234");
  const events: boolean[] = [];
  lock.onChange((v) => events.push(v));
  assert.deepEqual(await lock.setPresence("sekret", false), { ok: true });
  assert.equal(lock.isLocked(), true);
  assert.deepEqual(events, [true]);
});
