import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHandoff, HANDSHAKE_MS, LIVE_MS } from "./handoff.ts";
import { CHANNEL, envelope, readSignal } from "./protocol.ts";
import { kioskTabs } from "../web/src/kiosk.ts";
import { clockFace } from "../shared/src/format.ts";
import { startMinuteClock } from "../shared/src/minuteClock.ts";
import { RECONNECT_MIN_MS, RECONNECT_MAX_MS } from "../shared/src/constants.ts";

function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  let mounted = 0;
  let shown = false;
  let connects = 0;
  const handoff = createHandoff({
    mount(id) {
      assert.equal(mounted, 0);
      mounted = id;
    },
    drop() {
      assert.ok(mounted);
      mounted = 0;
    },
    visible(on) {
      shown = on;
    },
    reconnect(id) {
      assert.equal(id, mounted);
      connects++;
    },
  });
  handoff.start();
  return {
    ...handoff,
    tick: (ms: number) => t.mock.timers.tick(ms),
    view: () => [mounted, shown, connects],
  };
}

test("HTTP errors, missing assets or silent starts stay covered; only the current frame can hand off", (t) => {
  const h = setup(t);
  assert.deepEqual(h.view(), [1, false, 0]);
  h.tick(HANDSHAKE_MS);
  assert.deepEqual(h.view(), [0, false, 0]);
  h.tick(RECONNECT_MIN_MS);
  h.signal(1, "ready");
  assert.deepEqual(h.view(), [2, false, 0]);
  h.signal(2, "ready");
  assert.deepEqual(h.view(), [2, true, 0]);
  h.tick(LIVE_MS - 1);
  h.signal(2, "ready");
  h.tick(LIVE_MS - 1);
  assert.deepEqual(h.view(), [2, true, 0]);
  h.tick(1);
  assert.deepEqual(h.view(), [0, false, 0]);
  h.stop();
  h.tick(LIVE_MS);
  assert.deepEqual(h.view(), [0, false, 0]);
});

test("one bounded retry schedule across flaps; retain same document unless its build changes", (t) => {
  const h = setup(t);
  for (let i = 0; i < 10; i++) {
    h.signal(1, "ready");
    h.signal(1, "offline");
    h.signal(1, "offline");
    h.signal(1, "ready");
    h.tick(Math.min(RECONNECT_MIN_MS * 2 ** i, RECONNECT_MAX_MS) - 1);
    assert.deepEqual(h.view(), [1, false, i]);
    h.tick(1);
    assert.deepEqual(h.view(), [1, false, i + 1]);
  }
  h.signal(1, "ready");
  h.tick(RECONNECT_MAX_MS);
  h.signal(1, "ready");
  h.signal(1, "reload");
  h.signal(1, "ready");
  assert.deepEqual(h.view(), [0, false, 10]);
  h.tick(RECONNECT_MIN_MS);
  assert.deepEqual(h.view(), [2, false, 10]);
  h.signal(2, "ready");
  h.signal(2, "pending");
  assert.deepEqual(h.view(), [2, false, 10]);
  h.tick(HANDSHAKE_MS);
  assert.deepEqual(h.view(), [0, false, 10]);
});

test("reject signals from the wrong origin, window, protocol or load", () => {
  const peer = {} as Window;
  const origin = "http://panel.invalid";
  const receive = (source: Window | null, from: string, data: unknown) =>
    readSignal({ source, origin: from, data } as MessageEvent, peer, origin, 2);
  assert.equal(receive(peer, origin, envelope(2, "ready")), "ready");
  assert.equal(receive(null, origin, envelope(2, "ready")), undefined);
  assert.equal(receive({} as Window, origin, envelope(2, "ready")), undefined);
  assert.equal(receive(peer, "http://other.invalid", envelope(2, "ready")), undefined);
  assert.equal(receive(peer, origin, envelope(1, "ready")), undefined);
  assert.equal(receive(peer, origin, { channel: "other", id: 2, signal: "ready" }), undefined);
  assert.equal(receive(peer, origin, { channel: CHANNEL, id: 2, signal: "write" }), undefined);
});

test("only a legal confirmed tab is remembered, even across an already-unlocked reload", () => {
  let saved = "today";
  const pref = kioskTabs(() => ({
    getItem: () => saved,
    setItem: (_key, tab) => {
      saved = tab;
    },
  }));
  assert.equal(pref.confirmed("clock"), "today");
  assert.equal(pref.confirmed("today"), undefined);
  pref.locked();
  assert.equal(saved, "today");
  assert.equal(pref.confirmed("clock"), "today");
  pref.confirmed("glm");
  assert.equal(saved, "glm");
  pref.confirmed("clock");
  assert.equal(saved, "clock");
  pref.locked();
  saved = "/api/lock";
  assert.equal(pref.confirmed("clock"), undefined);
  assert.equal(saved, "clock");
  assert.equal(
    kioskTabs(() => {
      throw Error("disabled");
    }).confirmed("clock"),
    undefined,
  );
});

test("local clock paints immediately, flips at midnight, stops on disposal", (t) => {
  const now = new Date(2026, 9, 31, 23, 59, 59, 900).getTime();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const faces: ReturnType<typeof clockFace>[] = [];
  const stop = startMinuteClock((stamp) => faces.push(clockFace(stamp)));
  assert.deepEqual(faces, [{ time: "23:59", date: "2026年10月31日 星期六" }]);
  t.mock.timers.tick(100);
  assert.deepEqual(faces[1], { time: "00:00", date: "2026年11月1日 星期日" });
  stop();
  t.mock.timers.tick(60_000);
  assert.equal(faces.length, 2);
});
