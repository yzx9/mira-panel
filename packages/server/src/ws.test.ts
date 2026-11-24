import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { ServerMsg } from "@mira-panel/shared";
import { wirePanelSocket } from "./ws.ts";

const cookie = "browser=test-only";
const key = "test-controller";
const lifetime = 30 * 24 * 60 * 60_000;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function fixture(
  t: TestContext,
  expiry = Date.now() + lifetime,
  verify = async (candidate: string) => candidate === key,
) {
  const seen = { attaches: 0, samples: 0, closes: 0, frames: [] as string[] };
  const peers = new Set<Socket>();
  let push: (msg: ServerMsg) => void = () => assert.fail("no attachment");
  const server = createServer();
  server.on("connection", (peer) => {
    peers.add(peer);
    peer.once("close", () => peers.delete(peer));
  });
  wirePanelSocket(
    server,
    {
      attach(send) {
        push = send;
        seen.attaches++;
        return {
          message(raw) {
            seen.frames.push(raw);
            send({ type: "ping" });
          },
          close() {
            seen.closes++;
          },
        };
      },
    },
    { deadline: (value) => (value === cookie ? expiry : null) },
    verify,
    () => {
      seen.samples++;
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await Promise.all([
      ...Array.from(peers, (peer) => {
        const closed = once(peer, "close");
        peer.destroy();
        return closed;
      }),
      new Promise<void>((resolve) => server.close(() => resolve())),
    ]);
  });
  function dial(path: string, headers: Record<string, string> = {}) {
    const ws = new WebSocket(`ws://${host}${path}`, { headers });
    ws.on("error", () => {});
    return ws;
  }
  return { dial, host, origin: `http://${host}`, seen, ping: () => push({ type: "ping" }) };
}

test("browser admission requires both a matching Origin and a live cookie before attach or sample", async (t) => {
  const { dial, origin, seen } = await fixture(t);
  for (const [headers, status] of [
    [{ Cookie: cookie }, 403],
    [{ Cookie: cookie, Origin: "null" }, 403],
    [{ Cookie: cookie, Origin: origin.replace("http:", "ftp:") }, 403],
    [{ Cookie: cookie, Origin: `${origin}.invalid` }, 403],
    [{ Origin: origin }, 401],
    [{ Origin: origin, Cookie: "browser=not-trusted" }, 401],
  ] as [Record<string, string>, number][]) {
    await assert.rejects(once(dial("/ws", headers), "open"), {
      message: `Unexpected server response: ${status}`,
    });
  }
  assert.equal(seen.attaches, 0);
  assert.equal(seen.samples, 0);
  const ws = dial("/ws", { Origin: origin, Cookie: cookie });
  await once(ws, "open");
  const update = once(ws, "message");
  ws.send('{"type":"subscribe","tab":"today"}');
  await update;
  assert.equal(seen.attaches, 1);
  assert.equal(seen.samples, 1);
  assert.deepEqual(seen.frames, ['{"type":"subscribe","tab":"today"}']);
});

test("TLS-terminating proxy must preserve Host; forwarding headers cannot authorize a different Origin", async (t) => {
  const { dial, seen } = await fixture(t);
  const Host = "panel.example";
  const Origin = `https://${Host}`;
  const headers = {
    Cookie: cookie,
    Origin,
    "X-Forwarded-Host": Host,
    "X-Forwarded-Proto": "https",
  };
  await assert.rejects(once(dial("/ws", headers), "open"), {
    message: "Unexpected server response: 403",
  });
  assert.equal(seen.attaches, 0);
  await once(dial("/ws", { Cookie: cookie, Origin, Host }), "open");
  assert.equal(seen.attaches, 1);
});

test("thirty-day browser deadline survives the Node timer limit and closes a live stream", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const { dial, origin, ping } = await fixture(t, now + lifetime);
  const ws = dial("/ws", { Origin: origin, Cookie: cookie });
  await once(ws, "open");
  t.mock.timers.tick(2 ** 31 - 1);
  t.mock.timers.tick(lifetime - (2 ** 31 - 1) - 1);
  const update = once(ws, "message");
  ping();
  await update;
  const closed = once(ws, "close");
  t.mock.timers.tick(1);
  assert.equal((await closed)[0], 4401);
  await assert.rejects(once(dial("/ws", { Origin: origin, Cookie: cookie }), "open"), {
    message: "Unexpected server response: 401",
  });
});

test("a delayed timer cannot send a hub update after expiry", async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now });
  const { dial, origin, ping } = await fixture(t, now + lifetime);
  const ws = dial("/ws", { Origin: origin, Cookie: cookie });
  await once(ws, "open");
  ws.on("message", () => assert.fail("post-expiry update"));
  const closed = once(ws, "close");
  t.mock.timers.setTime(now + lifetime);
  ping();
  assert.equal((await closed)[0], 4401);
});

test("controller cannot attach via a cookie, early subscribe, or invalid key", async (t) => {
  const { dial, origin, seen } = await fixture(t);
  await assert.rejects(once(dial("/ws/controller", { Origin: origin, Cookie: cookie }), "open"), {
    message: "Unexpected server response: 403",
  });
  for (const frame of [
    "{",
    '{"type":"subscribe","tab":"clock"}',
    '{"type":"auth","key":"incorrect"}',
  ]) {
    const ws = dial("/ws/controller", { Cookie: cookie });
    await once(ws, "open");
    const closed = once(ws, "close");
    ws.send(frame);
    ws.send(JSON.stringify({ type: "auth", key }));
    assert.equal((await closed)[0], 1008);
  }
  assert.equal(seen.attaches, 0);
  assert.equal(seen.samples, 0);
});

test("controller only receives a clock subscription after successful first-frame verification", async (t) => {
  const checking = deferred<void>();
  const verified = deferred<boolean>();
  const { host, seen } = await fixture(t, undefined, (candidate) => {
    assert.equal(candidate, key);
    checking.resolve();
    return verified.promise;
  });
  // Same zero-dependency WebSocket implementation as the real companion.
  const ws = new globalThis.WebSocket(`ws://${host}/ws/controller`);
  t.after(() => ws.close());
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "auth", key }));
  ws.send('{"type":"subscribe","tab":"today"}');
  await checking.promise;
  assert.equal(seen.attaches, 0);
  assert.equal(seen.samples, 0);
  const update = once(ws, "message");
  verified.resolve(true);
  await update;
  ws.send('{"type":"subscribe","tab":"glm"}');
  const closed = once(ws, "close");
  ws.close();
  await closed;
  assert.equal(seen.attaches, 1);
  assert.equal(seen.samples, 1);
  assert.deepEqual(
    seen.frames.map((raw) => JSON.parse(raw)),
    [{ type: "subscribe", tab: "clock" }],
  );
});

test("controller authentication times out without attaching, even if a slow verifier later succeeds", async (t) => {
  const checking = deferred<void>();
  const verified = deferred<boolean>();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { dial, seen } = await fixture(t, undefined, () => {
    checking.resolve();
    return verified.promise;
  });
  const ws = dial("/ws/controller");
  await once(ws, "open");
  ws.send(JSON.stringify({ type: "auth", key }));
  await checking.promise;
  const closed = once(ws, "close");
  t.mock.timers.tick(5_000);
  assert.equal((await closed)[0], 1008);
  verified.resolve(true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(seen.attaches, 0);
  assert.equal(seen.samples, 0);
});
