// Server-authoritative lock: the panel's global state is a LEASE TABLE,
// not a client declaration and not a cookie. "Unlocked" means at least one
// unexpired lease exists; when the last one lapses (or someone hits the
// lock button) the panel re-locks itself and every subscriber hears the
// transition. This module is the single seam the page redirects, the write
// route, SSR bootstraps and the hub's cadence all read from.
//
// Persistence is boot-scoped: Linux uses its runtime directory; Darwin
// validates the kernel boot-session UUID before restoring the cache.
//
// Crypto: none beyond plain comparisons. The PIN is a 4-digit home-panel
// secret resolved at runtime from the panel's own store (env -> repo-root
// `.env`, see secrets.ts — never in code); the real brute-force defence is
// the exponential failure ladder below, since the keyspace is 10^4. The
// controller's device key (PANEL_CONTROLLER_KEY) is long random — the keyspace IS the
// defence, so it compares plainly with no ladder. See README's lock
// section for the trust level.

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

import {
  LOCK_LEASE_MS,
  PRESENCE_LEASE_MS,
  PIN_BACKOFF_BASE_MS,
  PIN_BACKOFF_MAX_MS,
  PIN_BACKOFF_RESET_MS,
} from "@mira-panel/shared";

import { panelSecret } from "./secrets.ts";

/** Pure: the delay owed for the n-th consecutive failure (1-based). */
export function backoffDelayMs(
  failures: number,
  base = PIN_BACKOFF_BASE_MS,
  max = PIN_BACKOFF_MAX_MS,
): number {
  if (failures <= 0) return 0;
  return Math.min(base * 2 ** (failures - 1), max);
}

/** Pure: which leases survive at `now` — empty table means locked. */
export function pruneLeases(leases: Record<string, number>, now: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [device, until] of Object.entries(leases)) if (until > now) out[device] = until;
  return out;
}

export type UnlockResult =
  | { ok: true }
  | { ok: false; configured: boolean }
  | { ok: false; busy: true };

export type PresenceResult = { ok: true } | { ok: false; reason: "wrong" | "unconfigured" };

/** The surface the hub consumes (cadence + transition broadcast). */
export interface LockView {
  isLocked(): boolean;
  onChange(cb: (locked: boolean) => void): () => void;
}

export type PresenceObservation = {
  kind: "snapshot" | "edge";
  state: "locked" | "unlocked" | "unknown";
  generation?: string;
  /** Only trusted local timestamps use the server clock domain. */
  observedAt?: number;
};

type RemoteReport =
  | boolean
  | "handshake"
  | "reset"
  | { present: boolean; kind: "snapshot" | "edge"; generation?: string };
type Goodbye = () => Promise<void>;

export interface LockModule extends LockView {
  /** In-memory unlock edge, before persistence; used to cancel queued writes. */
  onUnlock(cb: () => void): () => void;
  /** Sync cached flag for SSR bootstrap: a PIN is configured. */
  pinConfigured(): boolean;
  /** Explicit user lock: clear every lease and fence off automatic unlocks. */
  lockAll(onGoodbye?: Goodbye): Promise<void>;
  /** Shared PIN admission; checks the secret without changing any lease. */
  verifyPin(pin: string): Promise<UnlockResult>;
  /** Only the explicit global unlock issues a kiosk lease. */
  unlockWithPin(pin: string): Promise<UnlockResult>;
  /** Side-effect-free device authentication; never counts as a presence report. */
  verifyControllerKey(key: string): Promise<boolean>;
  /** Authenticated HTTP reports and trusted local observations share one reducer. */
  setPresence(key: string, report: RemoteReport, onGoodbye?: Goodbye): Promise<PresenceResult>;
  observePresence(observation: PresenceObservation, onGoodbye?: Goodbye): Promise<void>;
  presenceGeneration(): string;
  /** Re-read the PIN file once; boot awaits it to warm the cache. */
  warm(): Promise<void>;
}

export interface LockOptions {
  /** Lease table file. Persistence is best-effort: failures degrade to
   *  memory-only with a single stderr note, never a crash. */
  file: string;
  /** Darwin boot identity; null disables disk state when identity is unavailable. */
  bootSession?: string | null;
  /** Kiosk lease duration; defaults to LOCK_LEASE_MS (injectable for tests). */
  leaseMs?: number;
  /** Controller presence lease duration; defaults to PRESENCE_LEASE_MS. */
  presenceLeaseMs?: number;
  /** Resolves the configured PIN; null = not configured. */
  readPin?: () => Promise<string | null>;
  /** Resolves the controller device key; null = presence disabled. */
  readControllerKey?: () => Promise<string | null>;
  /** Backoff ladder overrides for tests. */
  backoffBaseMs?: number;
  backoffResetMs?: number;
  /** Clock override for tests. */
  now?: () => number;
}

type ManualHold = "await-lock" | "await-unlock" | null;
interface PersistedShape {
  leases: Record<string, number>;
  bootSession?: string;
  manualHold: ManualHold;
  screenLockSeen: boolean;
  leaveIssued: boolean;
}

const KIOSK_DEVICE = "kiosk";
/** The controller companion's lease; short-lived by design — the screen
 *  locking stops its renewals, so the lease lapses (PRESENCE_LEASE_MS) and
 *  a presence-only unlock ends. The explicit goodbye clears more than
 *  that; the lapse never does. */
export const CONTROLLER_DEVICE = "controller";

export async function createLock(opts: LockOptions): Promise<LockModule> {
  const file = opts.file;
  const bootSession =
    opts.bootSession === undefined && process.platform === "darwin"
      ? darwinBootSession()
      : opts.bootSession;
  let generation = randomUUID();
  let manualHold: ManualHold = null;
  let manualAt = -Infinity;
  let lastLocalSample = -Infinity;
  let screenLockSeen = false;
  let leaveIssued = false;
  let unlockEpoch = 0;
  const leaseMs = opts.leaseMs ?? LOCK_LEASE_MS;
  const presenceLeaseMs = opts.presenceLeaseMs ?? PRESENCE_LEASE_MS;
  const now = opts.now ?? Date.now;
  const readPin = opts.readPin ?? (async () => panelSecret("PANEL_PIN"));
  const readControllerKey =
    opts.readControllerKey ?? (async () => panelSecret("PANEL_CONTROLLER_KEY"));
  const backoffBase = opts.backoffBaseMs ?? PIN_BACKOFF_BASE_MS;
  const backoffReset = opts.backoffResetMs ?? PIN_BACKOFF_RESET_MS;

  let leases: Record<string, number> = {};
  let pinCache: string | null = null;
  let pinBusy = false;
  let failures = 0;
  let lastAttempt = 0;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(locked: boolean) => void>();
  const unlockListeners = new Set<() => void>();

  // ------------------------------------------------------------ persistence

  let persistBroken = false;
  let writes = Promise.resolve();

  function persist(): Promise<void> {
    if (bootSession === null) return Promise.resolve();
    // In-memory transitions never wait for I/O. Serialize durable snapshots so
    // a late rename from a renewal cannot replace a newer manual lock.
    const state = JSON.stringify({
      leases,
      bootSession,
      manualHold,
      screenLockSeen,
      leaveIssued,
    } satisfies PersistedShape);
    writes = writes.then(async () => {
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(tmp, state, { flag: "wx", mode: 0o600 });
        await rename(tmp, file);
      } catch (err) {
        if (!persistBroken) {
          persistBroken = true;
          process.stderr.write(`[mira-panel] lock persistence degraded to memory (${err})\n`);
        }
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
    return writes;
  }

  async function restore(): Promise<void> {
    if (bootSession === null) return;
    try {
      const parsed = JSON.parse(await readFile(file, "utf8")) as Partial<PersistedShape>;
      if (parsed.bootSession !== bootSession || !parsed.leases || typeof parsed.leases !== "object")
        return;
      if (
        parsed.manualHold != null &&
        parsed.manualHold !== "await-lock" &&
        parsed.manualHold !== "await-unlock"
      )
        return;
      manualHold = parsed.manualHold ?? null;
      screenLockSeen = parsed.screenLockSeen === true;
      leaveIssued = parsed.leaveIssued === true;
      // Legacy Linux files have only { leases }. Never restore a grant from
      // an unknown device, corrupt deadline, or another Darwin boot.
      for (const device of [KIOSK_DEVICE, CONTROLLER_DEVICE]) {
        const until = parsed.leases[device];
        if (
          !manualHold &&
          typeof until === "number" &&
          Number.isSafeInteger(until) &&
          until > now()
        )
          leases[device] = until;
      }
    } catch {
      // missing/corrupt file -> locked; the next transition rewrites it
    }
  }

  // ------------------------------------------------------------ transitions

  function isLocked(): boolean {
    // Non-mutating on purpose: the expiry timer OWNS the prune + transition
    // broadcast. A mutating read raced the timer and silently dropped the
    // locked event (observed as a flake under parallel test load) — state
    // reads never announce, only the timer does.
    const nowMs = now();
    return !Object.values(leases).some((until) => until > nowMs);
  }

  function announce(locked: boolean): void {
    for (const cb of listeners) cb(locked);
  }

  function armExpiry(): void {
    if (expiryTimer) clearTimeout(expiryTimer);
    expiryTimer = undefined;
    const untils = Object.values(pruneLeases(leases, now()));
    if (untils.length === 0) return;
    const wait = Math.max(0, Math.min(...untils) - now());
    expiryTimer = setTimeout(() => {
      expiryTimer = undefined;
      const wasUnlocked = Object.keys(leases).length > 0;
      // A lapsed lease prunes only itself, the controller's included: a
      // goodbye lost to sleep/network costs at most the presence-driven
      // unlock, never a kiosk PIN lease's remaining time. Clearing the
      // whole table is the explicit goodbye's job (setPresence), not the
      // expiry timer's.
      leases = pruneLeases(leases, now());
      if (wasUnlocked && Object.keys(leases).length === 0) {
        void persist();
        announce(true);
      } else {
        armExpiry(); // other leases still running
      }
    }, wait);
    expiryTimer.unref?.();
  }

  function issueLease(device: string, ms: number): void {
    leases = { ...leases, [device]: now() + ms };
    armExpiry();
  }

  /** Shared issuer tail: persist, then announce the locked->unlocked edge
   *  exactly once (renewals of a live lease stay silent). */
  async function issueAndNotify(device: string, ms: number): Promise<void> {
    const wasLocked = isLocked();
    const epoch = wasLocked ? ++unlockEpoch : unlockEpoch;
    leaveIssued = false;
    issueLease(device, ms);
    if (wasLocked) for (const cb of unlockListeners) cb();
    await persist();
    if (wasLocked && epoch === unlockEpoch && !isLocked()) announce(false);
  }

  async function clearLeases(onGoodbye?: Goodbye): Promise<void> {
    // A hello can observe an in-memory grant before its pending disk write
    // broadcasts the unlock. Always close that grant for those subscribers.
    const hadLease = Object.keys(leases).length > 0;
    leases = {};
    armExpiry();
    const shouldLeave = onGoodbye && !leaveIssued;
    if (shouldLeave) leaveIssued = true;
    const done = persist();
    if (hadLease) announce(true);
    await Promise.all([done, shouldLeave ? onGoodbye() : undefined]);
  }

  function lockAll(onGoodbye?: Goodbye): Promise<void> {
    const wasUnlocked = !isLocked();
    manualHold = "await-lock";
    manualAt = now();
    generation = randomUUID();
    return clearLeases(wasUnlocked ? onGoodbye : undefined);
  }

  async function verifyPin(pin: string): Promise<UnlockResult> {
    // Reserve before the secret read and hold through the failure delay. Busy
    // callers cannot guess in parallel, queue guesses, or extend the ladder.
    if (pinBusy) return { ok: false, busy: true };
    pinBusy = true;
    try {
      pinCache = await readPin();
      if (failures > 0 && now() - lastAttempt > backoffReset) failures = 0;
      lastAttempt = now();
      if (!pinCache) return { ok: false, configured: false };
      if (pin !== pinCache) {
        const delay = backoffDelayMs(++failures, backoffBase);
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        return { ok: false, configured: true };
      }
      failures = 0;
      return { ok: true };
    } finally {
      pinBusy = false;
    }
  }

  async function unlockWithPin(pin: string): Promise<UnlockResult> {
    const result = await verifyPin(pin);
    if (!result.ok) return result;
    manualHold = null;
    await issueAndNotify(KIOSK_DEVICE, leaseMs);
    return { ok: true };
  }

  async function applyPresence(
    { kind, state }: PresenceObservation,
    cycleEligible: boolean,
    onGoodbye?: Goodbye,
  ): Promise<void> {
    if (state === "unknown" || (kind === "snapshot" && state === "locked")) {
      // Reconcile only the controller's grant; a level is never a goodbye.
      if (!(CONTROLLER_DEVICE in leases)) return;
      delete leases[CONTROLLER_DEVICE];
      leases = pruneLeases(leases, now());
      armExpiry();
      if (isLocked()) announce(true);
      await persist();
      return;
    }
    if (state === "locked") {
      if (screenLockSeen) return;
      screenLockSeen = true;
      if (cycleEligible && manualHold === "await-lock") manualHold = "await-unlock";
      await clearLeases(onGoodbye);
      return;
    }
    const previouslyLocked = screenLockSeen;
    screenLockSeen = false;
    if (manualHold) {
      if (!(cycleEligible && kind === "edge" && manualHold === "await-unlock")) {
        if (previouslyLocked) await persist();
        return;
      }
      manualHold = null;
    }
    await issueAndNotify(CONTROLLER_DEVICE, presenceLeaseMs);
  }

  async function observePresence(
    observation: PresenceObservation,
    onGoodbye?: Goodbye,
  ): Promise<void> {
    const { generation: observedGeneration, observedAt } = observation;
    if (observedGeneration !== undefined && observedGeneration !== generation) return;
    if (observedAt !== undefined) {
      if (!Number.isFinite(observedAt) || observedAt <= manualAt || observedAt < lastLocalSample)
        return;
      lastLocalSample = observedAt;
    }
    await applyPresence(observation, true, onGoodbye);
  }

  async function checkControllerKey(key: string): Promise<PresenceResult> {
    // Re-read per call so rotation takes effect without restarting either end.
    const expected = await readControllerKey();
    if (!expected) return { ok: false, reason: "unconfigured" };
    return key === expected ? { ok: true } : { ok: false, reason: "wrong" };
  }

  async function setPresence(
    key: string,
    report: RemoteReport,
    onGoodbye?: Goodbye,
  ): Promise<PresenceResult> {
    const check = await checkControllerKey(key);
    if (!check.ok) return check;
    if (typeof report === "boolean") {
      // A legacy positive report might just be a renewal; it cannot prove
      // a new physical screen cycle after a manual lock.
      await applyPresence(
        { state: report ? "unlocked" : "locked", kind: report ? "snapshot" : "edge" },
        false,
        onGoodbye,
      );
    } else if (report === "reset") {
      // Start a new sender stream: no timed-out POST from the previous
      // connection may land behind a fresh reconnect snapshot.
      generation = randomUUID();
    } else if (report !== "handshake" && report.generation === generation) {
      await applyPresence(
        { state: report.present ? "unlocked" : "locked", kind: report.kind },
        true,
        onGoodbye,
      );
    }
    return { ok: true };
  }

  async function warm(): Promise<void> {
    pinCache = await readPin();
  }

  await restore();
  await warm();
  armExpiry();

  return {
    isLocked,
    pinConfigured: () => !!pinCache,
    lockAll,
    verifyPin,
    unlockWithPin,
    verifyControllerKey: async (key) => (await checkControllerKey(key)).ok,
    setPresence,
    observePresence,
    presenceGeneration: () => generation,
    warm,
    onUnlock(cb) {
      unlockListeners.add(cb);
      return () => unlockListeners.delete(cb);
    },
    onChange(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
  };
}

function darwinBootSession(): string | null {
  try {
    const uuid = execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    }).trim();
    if (/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(uuid)) return uuid;
  } catch {
    /* Fail closed: no cross-boot restore when identity is unavailable. */
  }
  process.stderr.write("[mira-panel] boot session unavailable; using in-memory leases\n");
  return null;
}

export function defaultLeasesFile(
  platform = process.platform,
  runtime = process.env.XDG_RUNTIME_DIR,
  home = homedir(),
): string {
  const dir =
    platform === "darwin"
      ? join(home, "Library/Caches")
      : runtime && isAbsolute(runtime)
        ? runtime
        : `/run/user/${process.getuid?.() ?? 0}`;
  return join(dir, "mira-panel", "leases.json");
}
