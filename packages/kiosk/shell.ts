import { clockFace } from "../shared/src/format.ts";
import { startMinuteClock } from "../shared/src/minuteClock.ts";
import { createHandoff } from "./handoff.ts";
import { CHANNEL, envelope, readSignal } from "./protocol.ts";

const clock = document.querySelector<HTMLElement>(".viewport")!;
const time = clock.querySelector("time")!;
const date = clock.querySelector(".clock-date")!;
function fit() {
  document.documentElement.style.setProperty(
    "--fit",
    String(Math.min(innerWidth / 2200, innerHeight / 1650)),
  );
}
fit();
window.addEventListener("resize", fit);
let frame: HTMLIFrameElement | undefined;
let load = 0;
const shell = createHandoff({
  mount(id) {
    load = id;
    frame = document.createElement("iframe");
    frame.inert = true;
    frame.name = `${CHANNEL}:${id}`;
    frame.title = "在线面板";
    frame.src = "/";
    document.body.append(frame);
  },
  visible(on) {
    if (frame) frame.inert = !on;
    clock.inert = on;
  },
  reconnect(id) {
    frame?.contentWindow?.postMessage(envelope(id, "connect"), location.origin);
  },
  drop() {
    frame?.remove();
    frame = undefined;
  },
});
window.addEventListener("message", (e) => {
  const signal = readSignal(e, frame?.contentWindow ?? null, location.origin, load);
  if (signal) shell.signal(load, signal);
});
let stopClock: (() => void) | undefined;
function start() {
  stopClock?.();
  stopClock = startMinuteClock((now) => {
    const face = clockFace(now);
    time.textContent = face.time;
    date.textContent = face.date;
  });
  shell.start();
}
window.addEventListener("pagehide", () => {
  shell.stop();
  stopClock?.();
});
window.addEventListener("pageshow", (e) => {
  if (e.persisted) start();
});
start();
