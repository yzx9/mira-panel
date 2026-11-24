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
const socketEndpoint = new URL("/ws/controller", url);
const endpoint = new URL("/api/presence", url);
endpoint.protocol = ["wss:", "https:"].includes(endpoint.protocol) ? "https:" : "http:";
const keyFile = process.env.PANEL_CONTROLLER_KEY_FILE;
if (!keyFile) {
  process.stderr.write("[companion] PANEL_CONTROLLER_KEY_FILE is required\n");
  process.exit(2);
}
const keyPath = keyFile.startsWith("~/") ? join(homedir(), keyFile.slice(2)) : keyFile;
async function readKey(signal: AbortSignal): Promise<string> {
  const key = (await readFile(keyPath, { encoding: "utf8", signal })).trim();
  if (!key) throw new Error("Empty controller key");
  return key;
}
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

// The key is required even when presence sampling is disabled.
const presence = helper
  ? createRemotePresence(
      async (report, connection) => {
        const signal = AbortSignal.any([connection, AbortSignal.timeout(5_000)]);
        try {
          const key = await readKey(signal);
          const response = await fetch(endpoint, {
            method: "POST",
            redirect: "error",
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
  const ws = new WebSocket(socketEndpoint);
  socket = ws;
  lastMessageAt = Date.now();
  ws.addEventListener("open", async () => {
    try {
      const key = await readKey(AbortSignal.timeout(5_000));
      if (socket === ws && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: "auth", key }));
    } catch {
      warn("controller unavailable; check device key file");
      ws.close();
    }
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
        attempts = 0;
        lastError = "";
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
  ws.addEventListener("close", (event) => {
    if (socket !== ws) return;
    if (event.code === 1008) warn("controller authentication rejected; check device key file");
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
