import { RECONNECT_MIN_MS, RECONNECT_MAX_MS, WATCHDOG_MS } from "../shared/src/constants.ts";
import type { Signal } from "./protocol.ts";

export const HANDSHAKE_MS = 30_000;
// The child's existing silent-socket watchdog gets first chance at reconnecting
// in place. This outer deadline also catches a dead JS runtime / navigation.
export const LIVE_MS = WATCHDOG_MS + HANDSHAKE_MS;

interface Host {
  mount(id: number): void;
  drop(): void;
  visible(on: boolean): void;
  reconnect(id: number): void;
}

/** The sole recovery scheduler in kiosk mode. Retain a hydrated frame for WS
 * failures; discard documents that cannot handshake or need a different build. */
export function createHandoff(host: Host) {
  let phase: "stopped" | "handshake" | "online" | "backoff" = "stopped";
  let id = 0;
  let frame = false;
  let delay = RECONNECT_MIN_MS;
  let healthySince = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function arm(ms: number, run: () => void) {
    clearTimeout(timer);
    timer = setTimeout(run, ms);
  }
  function attempt() {
    phase = "handshake";
    arm(HANDSHAKE_MS, () => fail(true));
    if (frame) host.reconnect(id);
    else {
      frame = true;
      host.mount(++id);
    }
  }
  function fail(replace: boolean) {
    host.visible(false);
    if (replace && frame) {
      frame = false;
      host.drop();
    }
    if (phase === "backoff") return;
    phase = "backoff";
    arm(delay, attempt);
    delay = Math.min(RECONNECT_MAX_MS, delay * 2);
  }
  return {
    start() {
      if (phase === "stopped") attempt();
    },
    signal(load: number, signal: Signal) {
      if (!frame || load !== id) return;
      if (signal === "reload") return fail(true);
      if (phase === "backoff") return;
      if (signal === "offline") return fail(false);
      if (signal === "pending" && phase === "online") {
        phase = "handshake";
        host.visible(false);
        arm(HANDSHAKE_MS, () => fail(true));
      }
      if (signal !== "ready") return;
      if (phase !== "online") {
        phase = "online";
        healthySince = Date.now();
        host.visible(true);
      } else if (Date.now() - healthySince >= RECONNECT_MAX_MS) delay = RECONNECT_MIN_MS;
      arm(LIVE_MS, () => fail(true));
    },
    stop() {
      clearTimeout(timer);
      phase = "stopped";
      host.visible(false);
      if (frame) host.drop();
      frame = false;
      delay = RECONNECT_MIN_MS;
    },
  };
}
