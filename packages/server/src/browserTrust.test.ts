import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openBrowserTrust, trustCookie } from "./browserTrust.ts";

async function temp(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "panel-trust-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("independent browser tokens persist as digests with a fixed deadline", async (t) => {
  const file = join(await temp(t), "state", "browser-trust.json");
  let ts = 100;
  let trust = await openBrowserTrust(file, () => ts);
  const tokens = await Promise.all([trust.issue(), trust.issue()]);
  assert.notEqual(tokens[0], tokens[1]);
  const disk = await readFile(file, "utf8");
  assert.deepEqual(
    Object.keys(JSON.parse(disk)).map((s) => /^[a-f0-9]{64}$/.test(s)),
    [true, true],
  );
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(file, ".."))).mode & 0o777, 0o700);
  trust = await openBrowserTrust(file, () => ts);
  const expiry = ts + 30 * 86400_000;
  ts = expiry - 1;
  for (const token of tokens) {
    assert.ok(!disk.includes(token));
    const header = trustCookie(token, true);
    assert.match(header, /HttpOnly/);
    assert.match(header, /SameSite=Strict/);
    assert.match(header, /; Secure/);
    const cookie = header.split(";")[0]!;
    assert.equal(trust.deadline(`other=x; ${cookie}`), expiry);
    assert.equal(trust.deadline(`${cookie}; ${cookie}`), null);
  }
  assert.equal(trust.deadline(undefined), null);
  assert.equal(trust.deadline(`mira_browser=${"x".repeat(43)}`), null);
  ts = expiry;
  assert.equal(trust.deadline(`mira_browser=${tokens[0]}`), null);
  await trust.issue();
  assert.equal(Object.keys(JSON.parse(await readFile(file, "utf8"))).length, 1);
});

test("unreadable state never becomes a memory-only grant", async (t) => {
  const dir = await temp(t);
  const file = join(dir, "state");
  await writeFile(file, "corrupt fixture");
  const invalid = await openBrowserTrust(file);
  assert.equal(invalid.deadline("mira_browser=test"), null);
  await assert.rejects(invalid.issue());
  assert.equal(await readFile(file, "utf8"), "corrupt fixture");
  const lateFailure = await openBrowserTrust(join(dir, "missing", "trust"));
  await writeFile(join(dir, "missing"), "not a directory");
  await assert.rejects(lateFailure.issue());
});
