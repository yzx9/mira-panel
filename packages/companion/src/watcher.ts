import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { PRESENCE_RENEW_MS } from "../../shared/src/constants.ts";

export interface ScreenObservation {
  kind: "snapshot" | "edge";
  state: "locked" | "unlocked" | "unknown";
  observedAt: number;
}
export interface Watcher {
  sample(): void;
  stop(): void;
}

// Both clocks are on the controller. Never deliver an unlock that sat in a
// pipe (or HTTP queue) through a suspend, even if the lease itself expired.
export function fresh(observedAt: number, now = Date.now()): boolean {
  return Number.isSafeInteger(observedAt) && observedAt <= now && now - observedAt <= 10_000;
}

export function parseObservation(line: string, now = Date.now()): ScreenObservation | null {
  const match = /^(snapshot|edge) (locked|unlocked|unknown) (\d+)$/.exec(line);
  if (!match || (match[1] === "edge" && match[2] === "unknown")) return null;
  const observedAt = Number(match[3]);
  if (!fresh(observedAt, now)) return null;
  return {
    kind: match[1] as ScreenObservation["kind"],
    state: match[2] as ScreenObservation["state"],
    observedAt,
  };
}

export function watchScreen(
  onObservation: (reading: ScreenObservation) => void,
  helper = process.env.PANEL_SCREEN_HELPER,
): Watcher {
  // Nix supplies a compiled helper. A plain checkout uses Apple's Swift
  // toolchain and the very same source, without writing into the checkout.
  const program = helper || "/usr/bin/swift";
  const args = helper ? [] : [fileURLToPath(new URL("./screen-watch.swift", import.meta.url))];
  let child: ReturnType<typeof launch> | undefined;
  let retry: NodeJS.Timeout | undefined;
  let delay = 1_000;
  let stopped = false;
  let warned = false;
  function launch() {
    return spawn(program, args, { stdio: ["pipe", "pipe", "ignore"] });
  }
  function start() {
    const current = launch();
    child = current;
    const lines = createInterface({ input: current.stdout });
    lines.on("line", (line) => {
      if (current !== child) return;
      const observation = parseObservation(line);
      if (!observation) return;
      delay = 1_000;
      warned = false;
      onObservation(observation);
    });
    function lost() {
      if (current !== child) return;
      child = undefined;
      lines.close();
      current.kill();
      if (!warned) {
        warned = true;
        process.stderr.write("[controller] screen helper unavailable; retrying without presence\n");
      }
      onObservation({ kind: "snapshot", state: "unknown", observedAt: Date.now() });
      retry = setTimeout(start, delay);
      delay = Math.min(2 * delay, 60_000);
    }
    current.once("close", lost);
    current.once("error", lost);
    current.stdin.on("error", lost); // includes EPIPE while sampling a dying helper
  }
  function sample() {
    if (!stopped && child?.stdin.writable) child.stdin.write("\n");
  }
  start();
  // The timer requests a live CGSession reading; it never posts a remembered
  // Boolean. A stuck or dead helper cannot keep a controller lease alive.
  const renew = setInterval(sample, PRESENCE_RENEW_MS);
  return {
    sample,
    stop() {
      stopped = true;
      clearInterval(renew);
      clearTimeout(retry);
      const current = child;
      child = undefined;
      current?.stdin.end();
      current?.kill();
    },
  };
}
