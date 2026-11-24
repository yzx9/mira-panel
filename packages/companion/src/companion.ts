// Remote controller entry point; zero npm dependencies (also runs directly
// from a flake source). The local Darwin server does not import this entry.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { GlmRailPayload, ServerMsg, TopicPayloadMap } from "../../shared/src/topics.ts";
import { RECONNECT_MAX_MS, RECONNECT_MIN_MS, WATCHDOG_MS } from "../../shared/src/constants.ts";
import { createNotifier, type NotificationSummary } from "./notifier.ts";
import { createRemotePresence } from "./remote.ts";
import { watchScreen, type Watcher } from "./watcher.ts";

const url = process.env.PANEL_URL ?? "";
if (!url) {
  process.stderr.write("[companion] PANEL_URL is required\n");
  process.exit(2);
}
const endpoint = new URL("/api/presence", url);
endpoint.protocol = endpoint.protocol === "wss:" ? "https:" : "http:";
const keyFile = process.env.PANEL_CONTROLLER_KEY_FILE;
const helper = process.env.PANEL_SCREEN_HELPER;
const alerts =
  process.platform === "darwin" && process.env.PANEL_NOTIFICATIONS !== "0"
    ? createNotifier()
    : null;
const summary: NotificationSummary = { fiveHourPct: null, todayCount: null };
let watcher: Watcher | undefined;
let lastError = "";
function warn(message: string): null {
  if (message !== lastError) process.stderr.write(`[companion] ${message}\n`);
  lastError = message;
  return null;
}

// Absence of the presence configuration leaves a fully functional notifier.
const presence =
  keyFile && helper
    ? createRemotePresence(
        async (report, connection) => {
          const signal = AbortSignal.any([connection, AbortSignal.timeout(5_000)]);
          const path = keyFile.startsWith("~/") ? join(homedir(), keyFile.slice(2)) : keyFile;
          try {
            const key = (await readFile(path, { encoding: "utf8", signal })).trim();
            if (!key) return warn("device key empty — presence idle");
            const response = await fetch(endpoint, {
              method: "POST",
              headers: { "X-Panel-Write": "1", "Content-Type": "application/json" },
              body: JSON.stringify({ ...report, key }),
              signal,
            });
            if (!response.ok) return warn(`presence rejected: HTTP ${response.status}`);
            const ack = (await response.json()) as { ok?: boolean; generation?: string };
            if (!ack.ok || typeof ack.generation !== "string" || !ack.generation)
              return warn("incompatible presence response");
            lastError = "";
            return ack.generation;
          } catch {
            return connection.aborted
              ? null
              : warn("presence unavailable; check device key file and panel connection");
          }
        },
        () => watcher?.sample(),
      )
    : null;
if (presence)
  watcher = watchScreen((reading) => {
    void presence.observe(reading);
  }, helper);

let socket: WebSocket | undefined;
let attempts = 0;
let retry: NodeJS.Timeout | undefined;
let lastMessageAt = Date.now();
function connect() {
  const ws = new WebSocket(url);
  socket = ws;
  lastMessageAt = Date.now();
  ws.addEventListener("open", () => {
    attempts = 0;
    ws.send(JSON.stringify({ type: "subscribe", tab: "clock" }));
  });
  ws.addEventListener("message", (ev) => {
    if (socket !== ws) return;
    lastMessageAt = Date.now();
    let msg: ServerMsg;
    try {
      msg = JSON.parse(String(ev.data)) as ServerMsg;
    } catch {
      return;
    }
    switch (msg?.type) {
      case "hello":
        alerts?.sync(msg.locked);
        void presence?.connect(); // authenticate then request a fresh snapshot
        break;
      case "locked":
        alerts?.transition(msg.locked, summary);
        if (msg.locked) void presence?.reconcile(); // fence may have changed
        break;
      case "update":
        if (msg.topic === "glm:rail")
          summary.fiveHourPct = (msg.data as GlmRailPayload).fiveHour?.pct ?? null;
        if (msg.topic === "today:counts")
          summary.todayCount = (msg.data as TopicPayloadMap["today:counts"]).count ?? null;
        break;
    }
  });
  ws.addEventListener("error", () => ws.close());
  ws.addEventListener("close", () => {
    if (socket !== ws) return;
    socket = undefined;
    presence?.disconnect();
    retry = setTimeout(connect, Math.min(RECONNECT_MIN_MS * 2 ** attempts++, RECONNECT_MAX_MS));
  });
}
connect();
const watchdog = setInterval(() => {
  if (Date.now() - lastMessageAt > WATCHDOG_MS) socket?.close();
}, 15_000);

function stop() {
  clearTimeout(retry);
  clearInterval(watchdog);
  presence?.disconnect();
  watcher?.stop();
  const ws = socket;
  socket = undefined;
  ws?.close();
}
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
