// Offline browser acceptance for the fixed canvas, rail controls, and LLM dialogs. Build first;
// provide PLAYWRIGHT_MODULE / CHROMIUM_BIN when using Nix's browser tooling.
// No application server, provider login or upstream requests are involved.
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { readFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { TODAY_PAGE_ROWS, taskListTitle } from "@mira-panel/shared";
import { createApp } from "../packages/server/src/app.ts";
import { openBrowserTrust, trustCookie } from "../packages/server/src/browserTrust.ts";
import { assemble, tabTitle } from "../packages/server/src/template.ts";

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright");
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// An out-of-tree build lets us check layout without overwriting a live worktree's assets.
const dist = resolve(process.env.PANEL_WEB_DIST || join(root, "packages/web/dist"));
const { render } = await import(pathToFileURL(join(dist, "server/entry-server.js")).href);
const client = join(dist, "client");
const shell = await readFile(join(client, "index.html"), "utf8");
const artifacts = process.env.ARTIFACT_DIR;
if (artifacts) await mkdir(artifacts, { recursive: true });
const now = Date.UTC(2026, 9, 31, 10, 0);
const health = { ok: true, stale: false, error: null, fetchedAt: "18:00" };
const state = {
  build: "llm-layout-test",
  now,
  glm: {
    ...health,
    fetchedAt: "17:58",
    usageHealth: { ...health, fetchedAt: "17:59" },
    fiveHour: { pct: 44, resetMs: now + 2 * 3600000 },
    weekly: { pct: 62, resetMs: now + 4 * 86400000 },
    mcp: {
      used: 298,
      total: 1000,
      remain: 702,
      pct: 29.8,
      resetMs: now + 86400000,
      details: Array.from({ length: 18 }, (_, i) => ({ name: `MCP tool ${i + 1}`, usage: i + 10 })),
    },
    usage: {
      calls: 1234,
      tokens: 318000000,
      models: Array.from({ length: 19 }, (_, i) => ({ name: `model-${i + 1}`, tokens: 80000 + i })),
      tools: [
        { name: "联网搜索", count: 227 },
        { name: "网页读取", count: 71 },
      ],
    },
  },
  codex: {
    ...health,
    primary: { usedPct: 14, windowMins: 300, resetMs: now + 3 * 3600000 },
    secondary: { usedPct: 33, windowMins: 10080, resetMs: now + 4 * 86400000 },
    planType: "plus",
    creditsBalance: "0",
    resetCredits: 1,
  },
  today: { ...health, fetchedAt: "18:01", count: 0, rows: [], plan: null },
  todayStats: null,
  tracker: { ...health, current: null },
  focus: { phase: "idle", startedAt: null, endsAt: null },
  deepseek: {
    ...health,
    fetchedAt: "18:02",
    balance: { available: true, currency: "CNY", total: 13.91, granted: 2.98, toppedUp: 10.92 },
  },
  tavily: {
    ...health,
    fetchedAt: "18:03",
    usage: { plan: "Researcher", used: 645, limit: 1000, pct: 64.5, keyUsed: 480 },
  },
};
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_BIN,
  headless: true,
  args: ["--no-sandbox"],
});
let checks = 0;
async function openFixture(
  fixture,
  {
    width = 2200,
    height = 1650,
    tab = "glm",
    js = true,
    locked = false,
    pinConfigured = true,
    manualFrames = false,
    tickingClock = false,
  } = {},
) {
  const context = await browser.newContext({
    viewport: { width, height },
    timezoneId: "Asia/Shanghai",
    javaScriptEnabled: js,
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    // Expected HTTP errors from mocked writes are asserted in the UI below.
    const expectedWriteError =
      /\/api\/(unlock|today\/(review|tasks\/[a-zA-Z0-9_-]+\/(start|done|undo-done|snooze|clear-time)))$/.test(
        msg.location().url,
      ) && /status of (403|409|502)\b/.test(msg.text());
    if (!expectedWriteError && (msg.type() === "error" || /hydration|mismatch/i.test(msg.text())))
      errors.push(msg.text());
  });
  if (tickingClock) await page.clock.install({ time: now });
  else await page.clock.setFixedTime(now);
  const events = new EventEmitter();
  const messages = { subscribe: [], refresh: [] };
  let connection;
  let connections = 0;
  let documents = 0;
  const send = (msg) => {
    if (msg.type === "locked") locked = msg.locked;
    connection.send(JSON.stringify(msg));
  };
  const hello = (subscription) =>
    send({
      type: "hello",
      build: fixture.build,
      now,
      locked,
      subscriptionId: subscription.subscriptionId,
    });
  const ack = (refresh) => send({ type: "ack", requestId: refresh.requestId });
  async function received(type, index) {
    const signal = AbortSignal.timeout(10_000);
    while (messages[type].length <= index) await once(events, type, { signal });
    return messages[type][index];
  }
  await page.routeWebSocket("**/ws", (socket) => {
    connections++;
    connection = socket;
    socket.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.type !== "subscribe" && msg.type !== "refresh") return;
      messages[msg.type].push(msg);
      if (!manualFrames) {
        if (msg.type === "subscribe") hello(msg);
        else ack(msg);
      }
      events.emit(msg.type);
    });
  });
  const html = assemble(shell, {
    title: tabTitle(tab),
    appHtml: await render(tab, fixture, locked, pinConfigured),
    bootstrap: { tab, state: fixture, locked, pinConfigured },
  });
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/assets/")) {
      await route.fulfill({ path: join(client, url.pathname) });
    } else if (url.pathname === "/api/browser/status") {
      await route.fulfill({ status: 204 }); // Already-admitted layout fixture.
    } else if (url.pathname.startsWith("/api/")) {
      await route.fulfill({ status: 501, body: "No fixture for this API route" });
    } else {
      if (route.request().resourceType() === "document") documents++;
      await route.fulfill({ contentType: "text/html", body: html });
    }
  });
  await page.goto("http://mira-panel.invalid/" + (tab === "clock" ? "" : tab));
  if (js) await received("subscribe", 0);
  await page.evaluate(() => document.fonts.ready);
  return {
    context,
    page,
    errors,
    received,
    send,
    hello,
    ack,
    counts: () => ({ documents, connections }),
    disconnect: () => connection.close(),
  };
}
async function assertFits(page) {
  const result = await page.evaluate(() => {
    const main = document.querySelector("main");
    const dialog = document.querySelector('[role="dialog"]');
    const rect = dialog?.getBoundingClientRect();
    const overflow = [
      ...document.querySelectorAll(
        ".llm-card, .usage-dialog, .usage-dialog-content, .llm-preview-column, " +
          ".focus-card, .focus-reminder, .today-list, .today-footer, .today-controls, " +
          ".today-summary, .today-summary [data-metric]",
      ),
    ]
      .filter((el) => el.scrollHeight > el.clientHeight + 2 || el.scrollWidth > el.clientWidth + 2)
      .map((el) => ({
        name: el.className,
        width: el.clientWidth,
        scrollWidth: el.scrollWidth,
        height: el.clientHeight,
        scrollHeight: el.scrollHeight,
      }));
    const rail = document.querySelector(".rail");
    const tabs = [...rail.querySelectorAll("nav .tab")];
    const current = tabs.filter((tab) => tab.getAttribute("aria-current") === "page");
    const footer = rail.querySelector(".rail-footer");
    const actions = rail.querySelector(".rail-actions");
    const rows = main.querySelector(".today-list table");
    const railBox = rail.getBoundingClientRect();
    const mainBox = main.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    return {
      tabOrder: tabs.map((tab) => tab.pathname),
      groupsFit: [...main.children]
        .filter((el) => el.matches(".card"))
        .every((card) => {
          const style = getComputedStyle(card);
          return card.matches(".clock")
            ? style.outlineStyle === "none"
            : style.outlineStyle === "solid" &&
                style.outlineWidth === "2px" &&
                style.borderRadius === "12px";
        }),
      tabsFit:
        tabs.length === 3 &&
        tabs.every(
          (tab) =>
            tab.offsetHeight === 320 &&
            tab.scrollHeight <= tab.clientHeight &&
            tab.scrollWidth <= tab.clientWidth,
        ) &&
        current.length === 1 &&
        current[0].pathname === location.pathname,
      fullHeight: mainBox.top === 0 && mainBox.bottom === railBox.bottom,
      railFits:
        footer.getBoundingClientRect().bottom === railBox.bottom &&
        rail.querySelector("nav").getBoundingClientRect().bottom < actionsBox.top &&
        [...actions.children].every((button) => {
          const box = button.getBoundingClientRect();
          return (
            box.top === actionsBox.top &&
            box.left >= actionsBox.left &&
            box.right <= actionsBox.right + 1
          );
        }),
      tasksFit: !rows || rows.getBoundingClientRect().bottom <= mainBox.bottom,
      mainScroll: main.scrollTop,
      mainOverflow: main.scrollHeight > main.clientHeight + 2,
      documentOverflow: document.documentElement.scrollHeight > innerHeight + 2,
      overflow,
      modalFits:
        !rect ||
        (rect.left >= 0 &&
          rect.top >= 0 &&
          rect.right <= innerWidth + 1 &&
          rect.bottom <= innerHeight + 1),
    };
  });
  assert.deepEqual(result, {
    tabOrder: ["/", "/today", "/glm"],
    groupsFit: true,
    tabsFit: true,
    fullHeight: true,
    railFits: true,
    tasksFit: true,
    mainScroll: 0,
    mainOverflow: false,
    documentOverflow: false,
    overflow: [],
    modalFits: true,
  });
  checks++;
}
// Compact notes can be visible text, a tooltip, or an accessible label on an icon.
function metricCopy(metric) {
  return metric.evaluate((el) =>
    [
      el.innerText,
      ...[el, ...el.querySelectorAll("[title], [aria-label]")].flatMap((node) => [
        node.title,
        node.getAttribute("aria-label"),
      ]),
    ].join(" "),
  );
}
function assertHorizontalRow(boxes) {
  assert.ok(boxes.every((box) => box && box.width > 0 && box.height > 0));
  assert.ok(
    Math.max(...boxes.map((box) => box.y)) < Math.min(...boxes.map((box) => box.y + box.height)),
  );
  for (let i = 1; i < boxes.length; i++)
    assert.ok(boxes[i - 1].x + boxes[i - 1].width <= boxes[i].x + 1);
}
async function assertTodayFooter(page) {
  const card = page.locator(".today-list");
  const footer = card.locator(".today-footer");
  const summary = footer.locator(".today-summary");
  const controls = footer.locator(".today-controls");
  const metrics = summary.locator("[data-metric]");
  assert.deepEqual(await metrics.evaluateAll((els) => els.map((el) => el.dataset.metric)), [
    "remaining",
    "logged",
    "estimate",
  ]);
  const tabs = controls.getByRole("group", { name: "清单类别" });
  const pager = controls.getByRole("navigation", { name: "翻页" });
  const buttons = ["待办", "稍后", "上一页", "下一页"].map((name, i) =>
    (i < 2 ? tabs : pager).getByRole("button", { name, exact: true }),
  );
  assert.equal(await controls.getByRole("button").count(), buttons.length);
  const centers = await summary.locator("dt svg, dd b, dd span").evaluateAll((els) =>
    els.map((el) => {
      const { y, height } = el.getBoundingClientRect();
      return y + height / 2;
    }),
  );
  assert.ok(
    Math.max(...centers) - Math.min(...centers) <= 1,
    "footer icons, values and units share a centerline",
  );
  assert.equal(await card.locator(".page-ind:visible").count(), 0);
  const [list, table, bar, summaryBox, controlBox] = await Promise.all(
    [card, card.locator("table"), footer, summary, controls].map((el) => el.boundingBox()),
  );
  const bottom = (box) => box.y + box.height;
  assert.ok(table.y >= list.y && bottom(table) <= bar.y + 1);
  assert.ok(table.width > list.width * 0.95 && bar.width > list.width * 0.95);
  assert.ok(bar.x > list.x && bar.x + bar.width < list.x + list.width);
  assert.ok(bottom(bar) < bottom(list) && bottom(list) - bottom(bar) < bar.height);
  assert.ok(bar.height < list.height / TODAY_PAGE_ROWS);
  for (const part of [summaryBox, controlBox]) {
    assert.ok(part.y >= bar.y - 1 && bottom(part) <= bottom(bar) + 1);
  }
  assertHorizontalRow([summaryBox, controlBox]);
  assertHorizontalRow(
    await Promise.all([...(await metrics.all()), ...buttons].map((el) => el.boundingBox())),
  );
  assert.ok(controlBox.x + controlBox.width >= table.x + table.width - list.width * 0.03);
  for (const button of buttons.slice(0, 2)) {
    assert.equal(
      await button.evaluate((el) => getComputedStyle(el.firstElementChild || el).writingMode),
      "horizontal-tb",
    );
  }
  return bar;
}
async function assertPager(controls, previousDisabled, nextDisabled) {
  for (const [name, disabled] of [
    ["上一页", previousDisabled],
    ["下一页", nextDisabled],
  ]) {
    const button = controls.getByRole("button", { name, exact: true });
    assert.ok(await button.isVisible());
    assert.equal(await button.isDisabled(), disabled);
    assert.equal(
      await button.evaluate((el) => getComputedStyle(el).borderTopStyle),
      disabled ? "dashed" : "solid",
    );
    assert.equal(
      await button.locator("svg").evaluate((el) => getComputedStyle(el).fill === "none"),
      disabled,
    );
  }
}
async function screenshot(page, name) {
  if (artifacts) await page.screenshot({ path: join(artifacts, `${name}.png`) });
}
// Drive the actual gate, Set-Cookie, document reload and hydrated panel under
// one browser cookie jar. Intercept every request; never bind a live listener.
async function checkBrowserEnrollment(app) {
  const context = await browser.newContext({ viewport: { width: 2200, height: 1650 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (msg) => {
    if (msg.type() === "error" || /hydration|mismatch/i.test(msg.text())) errors.push(msg.text());
  });
  const events = new EventEmitter();
  await page.routeWebSocket("**/ws", (ws) =>
    ws.onMessage((raw) => {
      if (JSON.parse(String(raw)).type === "subscribe") events.emit("subscribe");
    }),
  );
  await page.route("**/*", async (route) => {
    const request = route.request();
    const response = await app.request(request.url(), {
      method: request.method(),
      headers: await request.allHeaders(),
      body: request.postData(),
    });
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    });
  });
  await page.goto("https://mira-panel.invalid/today");
  assert.ok(await page.getByRole("heading", { name: "验证浏览器" }).isVisible());
  assert.equal(await page.locator(".rail, .today-list, #app").count(), 0);
  await screenshot(page, "browser-enrollment");
  for (const digit of ["1", "2", "3", "4"])
    await page.getByRole("button", { name: digit, exact: true }).click();
  await Promise.all([
    once(events, "subscribe", { signal: AbortSignal.timeout(10_000) }),
    page.getByRole("button", { name: "验证", exact: true }).click(),
  ]);
  await page.locator(".today-list").getByText("并发样本甲").waitFor();
  assert.deepEqual(errors, []);
  await context.close();
}

// Use Hono's real route table and production renderer, but no listeners,
// lease files or upstreams. Render all requests before inspecting any HTML:
// a module-global memory history or data cache would cross-contaminate them.
async function checkSsrRoutes(tasks, trust) {
  const headers = { Cookie: trustCookie(await trust.issue(), false).split(";", 1)[0] };
  function appFor(marker, locked) {
    return createApp({
      build: tasks.build,
      hub: {
        get: async (source) => ({
          ...health,
          payload:
            source === "today"
              ? {
                  ...tasks.today,
                  count: 1,
                  rows: [{ ...tasks.today.rows[0], title: marker }],
                }
              : null,
        }),
        peek: () => null,
      },
      trust,
      lock: {
        isLocked: () => locked,
        onUnlock() {},
        pinConfigured: () => true,
        verifyPin: async (pin) => (pin === "1234" ? { ok: true } : { ok: false, configured: true }),
      },
      focus: { returned() {} },
      renderPage: async (tab, state, locked, pinConfigured) =>
        assemble(shell, {
          title: tabTitle(tab),
          appHtml: await render(tab, state, locked, pinConfigured),
          bootstrap: { tab, state, locked, pinConfigured },
        }),
      staticRoots: [client],
      clientInfo: () => null,
    });
  }
  const a = appFor("并发样本甲", false);
  const b = appFor("并发样本乙", false);
  const locked = appFor("锁定样本", true);
  await checkBrowserEnrollment(a);
  for (const [app, path, target] of [
    [a, "/vikunja", "/today"],
    [locked, "/vikunja", "/"],
    [locked, "/today", "/"],
  ]) {
    const res = await app.request(path, { headers });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), target);
  }
  const cases = [
    [a, "/today", "today", "并发样本甲"],
    [locked, "/clock", "clock"],
    [b, "/today", "today", "并发样本乙"],
    [a, "/glm", "glm"],
    [b, "/index.html", "clock"],
  ];
  const responses = await Promise.all(cases.map(([app, path]) => app.request(path, { headers })));
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  for (const [i, [app, path, tab, marker]] of cases.entries()) {
    const res = responses[i];
    assert.equal(res.status, 200);
    // Navigate to the original alias, with document JS disabled; assert
    // visible SSR text, not an accidental match in the JSON bootstrap.
    const body = await res.text();
    await page.route("**/*", (route) =>
      route.request().resourceType() === "document"
        ? route.fulfill({ contentType: "text/html", body })
        : new URL(route.request().url()).pathname.startsWith("/assets/")
          ? route.fulfill({ path: join(client, new URL(route.request().url()).pathname) })
          : route.fulfill({ status: 204 }),
    );
    await page.goto(`http://mira-panel.invalid${path}`);
    const main = page.locator("main");
    assert.equal(await page.title(), tabTitle(tab));
    assert.equal(
      await page.locator('nav a[aria-current="page"]').getAttribute("href"),
      tab === "clock" ? "/" : `/${tab}`,
    );
    assert.ok(
      await main
        .locator({ today: ".today-list", glm: ".llm-card", clock: ".clock-time" }[tab])
        .first()
        .isVisible(),
    );
    const text = await main.innerText();
    const markers = text.match(/并发样本[甲乙]|锁定样本/g) ?? [];
    assert.deepEqual(markers, marker ? [marker] : []);
    assert.ok(
      await page
        .getByRole("button", { name: app === locked ? "解锁" : "锁定", exact: true })
        .isVisible(),
    );
    await page.unroute("**/*");
  }
  await context.close();
}
// Drive the wire one frame at a time: navigating never waits for a hello, a
// fetch, or even one replayed topic. A matching hello fences the FIFO stream;
// updates themselves intentionally have no request/subscription identifier.
async function checkManualReconnect() {
  const f = await openFixture(state, { manualFrames: true, tickingClock: true });
  const { page } = f;
  const notice = page.getByText("⚠ 连接断开", { exact: true });
  const button = page.getByRole("button", { name: "刷新数据" });
  f.hello(await f.received("subscribe", 0));
  // Freeze the backoff timer so only a button click can start this retry.
  await page.clock.pauseAt(now + 60_000);
  await f.disconnect();
  await notice.waitFor();
  let checks = 0;
  await page.route("**/api/browser/status", async (route) => {
    checks++;
    await route.fulfill({ status: 204 });
  });
  await button.evaluate((el) => {
    el.click();
    el.click();
  });
  const first = await f.received("subscribe", 1);
  assert.equal(checks, 1);
  f.send({ type: "ping" });
  await button.dispatchEvent("click");
  const retry = await f.received("subscribe", 2);
  assert.equal(retry.tab, first.tab);
  assert.notEqual(retry.subscriptionId, first.subscriptionId);
  f.hello(first);
  await button.dispatchEvent("click");
  // Still in recovery: the stale hello didn't turn this click into a refresh.
  f.hello(await f.received("subscribe", 3));
  await notice.waitFor({ state: "hidden" });
  assert.deepEqual(f.counts(), { documents: 1, connections: 2 });
  assert.deepEqual(f.errors, []);
  await f.context.close();
}

async function checkNavigation(tasks) {
  const initial = await openFixture(tasks, { tab: "today", manualFrames: true });
  // The SSR bootstrap itself is authoritative; don't wait for a redundant
  // hello/replay before permitting actions on the first document.
  assert.ok(
    await initial.page.getByRole("button", { name: "完成 示例任务 1", exact: true }).isEnabled(),
  );
  assert.deepEqual(initial.errors, []);
  await initial.context.close();

  const boot = structuredClone(state);
  boot.today = { ...health, count: tasks.today.count, rows: null, plan: null };
  const f = await openFixture(boot, { manualFrames: true });
  const { page } = f;
  const main = page.locator("main");
  const rail = await page.locator(".rail").elementHandle();
  const links = page.locator(".rail nav a");
  const task = page.getByRole("button", { name: "完成 示例任务 1", exact: true });
  const update = (topic, data) => f.send({ type: "update", topic, now, data });
  const clickTab = (path) => page.locator(`.rail nav a[href="${path}"]`).click();
  let next = 0;
  const ids = new Set();
  let connections = 1;
  async function routeIs(tab) {
    const path = tab === "clock" ? "/" : `/${tab}`;
    await page.waitForFunction(
      ([path, title]) => location.pathname === path && document.title === title,
      [path, tabTitle(tab)],
    );
    await page.locator(`.rail nav a[href="${path}"][aria-current="page"]`).waitFor();
    assert.equal(await page.locator('.rail nav a[aria-current="page"]').count(), 1);
    assert.deepEqual(await links.evaluateAll((as) => as.map((a) => a.getAttribute("href"))), [
      "/",
      "/today",
      "/glm",
    ]);
    assert.deepEqual(f.counts(), { documents: 1, connections });
    assert.ok(
      await rail.evaluate(
        (el) => el.ownerDocument === document && el === document.querySelector(".rail"),
      ),
    );
  }
  async function subscription(tab) {
    const msg = await f.received("subscribe", next++);
    assert.equal(msg.tab, tab);
    assert.ok(Number.isSafeInteger(msg.subscriptionId));
    assert.ok(!ids.has(msg.subscriptionId), "subscription IDs must be distinct on one connection");
    ids.add(msg.subscriptionId);
    await routeIs(tab);
    return msg;
  }
  // A visible change in an *accepted* rail frame proves earlier queued
  // messages have been delivered, before making negative assertions.
  async function barrier(pct) {
    update("glm:rail", { ...health, fiveHour: { ...state.glm.fiveHour, pct } });
    await page.waitForFunction(
      (n) => document.querySelector(".llm-preview").innerText.includes(`${n}`),
      pct,
    );
  }
  async function writesEnabled() {
    await page.waitForFunction(
      () => document.querySelector('[aria-label="完成 示例任务 1"]')?.disabled === false,
    );
  }
  const loading = main.getByText(/正在加载/).first();
  f.hello(await subscription("glm"));
  await clickTab("/today");
  const skippedToday = await subscription("today");
  await loading.waitFor();
  assert.equal(await task.count(), 0);
  assert.doesNotMatch(await main.innerText(), /暂无待办/);
  await page.goBack();
  const skippedGlm = await subscription("glm");
  assert.match(await main.innerText(), /更新于 17:59/); // warm GLM, no hello
  await page.goForward();
  const current = await subscription("today");
  await loading.waitFor();
  // A delayed hello+replay for the *same* tab two clicks ago cannot
  // populate the cold cache or contribute to this route's write readiness.
  f.hello(skippedToday);
  update("today:full", { ...tasks.today, rows: [{ ...tasks.today.rows[0], title: "旧订阅任务" }] });
  update("today:focus", tasks.focus);
  f.hello(skippedGlm);
  f.hello(current);
  await barrier(71);
  assert.doesNotMatch(await main.innerText(), /旧订阅任务/);
  assert.ok(await loading.isVisible());
  update("today:full", tasks.today);
  update("today:tracker", tasks.tracker);
  await barrier(72);
  // A partially loaded implementation may withhold the row altogether.
  assert.ok(!(await task.count()) || (await task.isDisabled()));
  update("today:focus", tasks.focus);
  await writesEnabled(); // today:stats is still withheld

  await page.getByRole("button", { name: "刷新数据" }).click();
  const oldRefresh = await f.received("refresh", 0);
  await clickTab("/glm");
  f.hello(await subscription("glm"));
  update("today:focus-rail", state.focus);
  update("today:counts", { ...health, count: 97 });
  await page
    .locator(".today-preview-count")
    .getByText(/97\s*项/)
    .first()
    .waitFor();
  await page.goBack();
  const warm = await subscription("today");
  // Off-tab count/focus projections must not overwrite richer detail snapshots.
  assert.match(await main.locator('[data-metric="remaining"]').innerText(), /11\s*\/\s*14/);
  assert.match(await main.locator(".focus-card").innerText(), /示例任务 3/);
  assert.ok(await task.isVisible());
  assert.ok(await task.isDisabled());
  f.hello(warm);
  await page.getByRole("button", { name: "刷新数据" }).click();
  const freshRefresh = await f.received("refresh", 1);
  assert.ok(Number.isSafeInteger(oldRefresh.requestId));
  assert.ok(Number.isSafeInteger(freshRefresh.requestId));
  assert.notEqual(freshRefresh.requestId, oldRefresh.requestId);
  f.ack(oldRefresh);
  update("today:full", tasks.today);
  update("today:focus", tasks.focus);
  await barrier(73);
  assert.ok(await task.isDisabled()); // a cached tracker is not a replay
  assert.doesNotMatch(await page.locator(".rail-notice").innerText(), /已检查数据/);
  f.ack(freshRefresh);
  await page.getByText("已检查数据", { exact: true }).waitFor();
  update("today:tracker", tasks.tracker);
  await writesEnabled();

  await f.disconnect();
  await page.getByText("⚠ 连接断开", { exact: true }).waitFor();
  assert.ok(await task.isDisabled());
  connections++;
  ids.clear();
  const reconnect = await subscription("today");
  assert.ok(await task.isDisabled());
  f.hello(reconnect);
  update("today:tracker", tasks.tracker);
  update("today:focus", tasks.focus);
  await barrier(74);
  assert.ok(await task.isDisabled()); // a cached list is not a replay either
  update("today:full", tasks.today);
  await writesEnabled();

  // The history entry behind Today is a data tab. Lock must hide all
  // private detail and prevent Back from reactivating that entry.
  f.send({ type: "locked", now, locked: true });
  f.hello(await subscription("clock"));
  await page.getByRole("button", { name: "解锁", exact: true }).waitFor();
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        window.addEventListener("popstate", () => resolve(), { once: true });
        history.back();
      }),
  );
  await routeIs("clock");
  assert.equal(await main.locator(".today-list, .llm-card").count(), 0);
  // Exercise a successful local PIN POST (and use its actual lease level
  // in future hellos), not just a synthetic remote unlock broadcast.
  await page.route("**/api/unlock", async (route) => {
    assert.equal(route.request().method(), "POST");
    assert.equal(route.request().headers()["x-panel-write"], "1");
    f.send({ type: "locked", now, locked: false });
    await route.fulfill({ json: { ok: true } });
  });
  await page.getByRole("button", { name: "解锁", exact: true }).click();
  const pad = page.getByRole("dialog", { name: "输入解锁 PIN" });
  for (const digit of ["1", "2", "3", "4"])
    await pad.getByRole("button", { name: digit, exact: true }).click();
  await pad.getByRole("button", { name: "解锁" }).click();
  // An implementation may renew the unlocked clock subscription before
  // the router completes its replace to the remembered data tab.
  if ((await f.received("subscribe", next)).tab === "clock") next++;
  const unlocked = await subscription("today");
  await loading.waitFor();
  assert.equal(await task.count(), 0, "lock purged warm task details");
  f.hello(unlocked);
  update("today:full", tasks.today);
  update("today:focus", tasks.focus);
  update("today:tracker", tasks.tracker);
  await writesEnabled();
  await clickTab("/glm");
  const coldGlm = await subscription("glm");
  await loading.waitFor();
  assert.doesNotMatch(await main.innerText(), /更新于 17:59/);
  f.hello(coldGlm);
  update("deepseek", { ...state.deepseek, fetchedAt: "18:33" });
  await main.getByText(/更新于 18:33/).waitFor();
  assert.ok(await loading.isVisible(), "an individual card can become ready before its siblings");
  assert.deepEqual(f.errors, []);
  await f.context.close();
}
async function checkStartRecency(tasks) {
  const fixture = structuredClone(tasks);
  const rows = fixture.today.rows;
  const row = (n) => rows[n - 1];
  row(9).childIds = [row(10).id];
  Object.assign(row(10), { depth: 1, parentId: row(9).id });
  fixture.tracker.current = null;
  fixture.focus = state.focus;
  const midnight = now + 6 * 3_600_000; // midnight in the fixture's Asia/Shanghai timezone
  fixture.today.plan.validUntil = midnight;
  const { page, context, errors, send, received } = await openFixture(fixture, { tab: "today" });
  const controls = page.locator(".today-controls");
  const titles = page.locator(".today-task-name");
  async function expectRows(...ids) {
    await titles.nth(ids.length - 1).waitFor();
    await page.waitForFunction(
      (title) => document.querySelector(".today-task-name")?.textContent === title,
      taskListTitle(row(ids[0])),
    );
    assert.deepEqual(
      await titles.allTextContents(),
      ids.map((n) => taskListTitle(row(n))),
    );
  }
  const start = (n) => page.getByRole("button", { name: `计时 ${row(n).title}`, exact: true });
  const mockStart = (n, handler) =>
    page.route(`**/api/today/tasks/${row(n).id}/start`, (route) => {
      assert.equal(route.request().method(), "POST");
      assert.equal(route.request().headers()["x-panel-write"], "1");
      return handler(route);
    });
  const tracker = (n) =>
    send({
      type: "update",
      topic: "today:tracker",
      now,
      data: { ...fixture.tracker, current: n ? { id: row(n).id, title: row(n).title } : null },
    });
  await controls.getByRole("button", { name: "下一页" }).click();
  await expectRows(9, 10, 11);
  await mockStart(11, (route) => route.fulfill({ status: 502, json: { result: "unavailable" } }));
  await start(11).click();
  await page.getByText("操作失败，请检查 SP", { exact: true }).waitFor();
  await assertPager(controls, false, true);
  await expectRows(9, 10, 11);

  // The tracker may announce the task before the HTTP result. The update alone
  // must not yank the operator off page two or promote an unconfirmed start.
  const ack = Promise.withResolvers();
  await mockStart(10, async (route) => {
    tracker(10);
    await ack.promise;
    await route.fulfill({ json: { result: "ok" } });
  });
  await start(10).click();
  await page.locator(".today-list").getByText("计时中", { exact: true }).waitFor();
  await assertPager(controls, false, true);
  await expectRows(9, 10, 11);
  ack.resolve();
  await expectRows(9, 10, 1, 2, 3, 4, 5, 6);
  await assertPager(controls, true, false);

  await screenshot(page, "today-start-from-page-two");
  // Task 5 also appears in Later because its child has a scheduled time.
  await controls.getByRole("button", { name: "稍后", exact: true }).click();
  await mockStart(5, (route) => route.fulfill({ json: { result: "ok" } }));
  await start(5).click();
  await expectRows(5, 6, 9, 10, 1, 2, 3, 4);
  assert.equal(
    await controls.getByRole("button", { name: "待办" }).getAttribute("aria-pressed"),
    "true",
  );
  // The bootstrap still contains the original SP order and an idle tracker.
  await page.reload();
  await received("subscribe", 1);
  await expectRows(5, 6, 9, 10, 1, 2, 3, 4);
  // An expired snapshot must stop applying yesterday's ranks, even before a
  // fresh daily plan arrives. Its first valid replacement must not revive them.
  send({ type: "update", topic: "today:full", now: midnight, data: fixture.today });
  await expectRows(1, 2, 3, 4, 5, 6, 7, 8);
  send({
    type: "update",
    topic: "today:full",
    now: midnight,
    data: {
      ...fixture.today,
      plan: { ...fixture.today.plan, validUntil: midnight + 86_400_000, scheduled: 17 },
    },
  });
  await page.locator('[data-metric="remaining"]').getByText(/17/).waitFor();
  await expectRows(1, 2, 3, 4, 5, 6, 7, 8);
  assert.deepEqual(errors, []);
  await context.close();
}
try {
  const { context, page, errors, send } = await openFixture(state);
  assert.equal(await page.title(), "Mira Monitor · LLM 用量");
  assert.equal(await page.locator("details").count(), 0);
  assert.match(await page.locator(".llm-preview").innerText(), /44[\s\S]*% 已用[\s\S]*33/);
  assert.equal(
    await page
      .locator(".llm-card .bar i")
      .first()
      .evaluate((el) => el.style.width),
    "44%",
  );
  const columns = await page.locator(".llm-preview-column").evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y };
    }),
  );
  assert.equal(columns[0].y, columns[1].y);
  assert.ok(columns[1].x > columns[0].x);
  const headings = await page.locator(".llm-preview-heading").evaluateAll((els) =>
    els.map((el) => {
      const name = el.querySelector(".llm-preview-name");
      const window = el.querySelector(".llm-preview-window");
      const nameRect = name.getBoundingClientRect();
      const windowRect = window.getBoundingClientRect();
      return {
        sameLine: windowRect.left >= nameRect.right && windowRect.top < nameRect.bottom,
        nameWeight: getComputedStyle(name).fontWeight,
        windowWeight: getComputedStyle(window).fontWeight,
      };
    }),
  );
  assert.equal(headings.length, 2);
  for (const heading of headings) {
    assert.equal(heading.sameLine, true);
    assert.equal(heading.nameWeight, "900");
    assert.equal(heading.windowWeight, "400");
  }
  assert.match(await page.locator(".glm-quota-updated").innerText(), /更新于 17:58/);
  assert.match(await page.locator(".glm-usage-updated").innerText(), /更新于 17:59/);
  assert.match(await page.locator(".llm-card").nth(1).innerText(), /更新于 18:00/);
  assert.match(await page.locator("main .card").nth(2).innerText(), /更新于 18:02/);
  assert.match(await page.locator("main .card").nth(3).innerText(), /更新于 18:03/);
  const [left, right] = await page
    .locator("main > .card:not(.wide)")
    .evaluateAll((cards) => cards.map((card) => card.getBoundingClientRect().toJSON()));
  const mainBox = await page.locator("main").boundingBox();
  assert.equal(left.x - mainBox.x, 16);
  assert.equal(right.x - left.right, 16);
  assert.equal(mainBox.x + mainBox.width - right.right, 16);
  for (const row of [".duo-strip", ".quota-reset-row"]) {
    const starts = await page
      .locator(`${row} > *`)
      .evaluateAll((cols) => cols.map((col) => col.getBoundingClientRect().left));
    assert.deepEqual(starts, [left.x + 24, right.x + 24]);
  }
  await screenshot(page, "llm-used-overview");
  await assertFits(page);

  const today = page.getByRole("button", { name: "查看今日用量明细" });
  await today.click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  assert.equal(await page.locator(".usage-dialog-table tbody tr").count(), 8);
  assert.equal(
    await page
      .locator(".usage-dialog-heading button")
      .evaluate((el) => el === document.activeElement),
    true,
  );
  assert.deepEqual(
    await page.locator("#app > :is(.rail, main)").evaluateAll((els) => els.map((el) => el.inert)),
    [true, true],
  );
  await page.keyboard.press("Shift+Tab");
  assert.equal(
    await page
      .getByRole("button", { name: "下一页" })
      .evaluate((el) => el === document.activeElement),
    true,
  );
  await page.keyboard.press("Tab");
  assert.equal(
    await page
      .locator(".usage-dialog-heading button")
      .evaluate((el) => el === document.activeElement),
    true,
  );
  await assertFits(page);
  await screenshot(page, "today-dialog");
  await page.getByRole("button", { name: "下一页" }).click();
  assert.match(await dialog.innerText(), /model-9/);
  await page.getByRole("button", { name: "下一页" }).click();
  assert.match(await dialog.innerText(), /联网搜索/);
  assert.equal(await page.getByRole("button", { name: "下一页" }).count(), 0);
  await assertFits(page);
  // A live update can shorten a list while its last page is open. It must
  // clamp the page index instead of leaving an empty, unreachable page.
  send({
    type: "update",
    topic: "glm:usage",
    now,
    data: {
      ...health,
      stale: true,
      fetchedAt: "18:04",
      usage: { ...state.glm.usage, models: state.glm.usage.models.slice(0, 1), tools: [] },
    },
  });
  await page.waitForFunction(
    () => document.querySelectorAll(".usage-dialog-table tbody tr").length === 1,
  );
  assert.match(await dialog.innerText(), /model-1/);
  assert.match(await dialog.innerText(), /数据过期[\s\S]*更新于 18:04/);
  assert.match(await page.locator(".glm-quota-updated").innerText(), /更新于 17:58/);
  assert.doesNotMatch(await page.locator(".llm-preview").innerText(), /数据过期/);
  assert.equal(await page.locator(".usage-dialog-pager").count(), 0);
  await assertFits(page);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await today.evaluate((el) => el === document.activeElement), true);
  assert.deepEqual(
    await page.locator("#app > :is(.rail, main)").evaluateAll((els) => els.map((el) => el.inert)),
    [false, false],
  );

  await page.getByRole("button", { name: "查看 MCP 用量明细" }).click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /MCP 本月明细[\s\S]*更新于 17:58/);
  await screenshot(page, "mcp-dialog");
  await page.getByRole("button", { name: "下一页" }).click();
  await assertFits(page);
  await page.getByRole("button", { name: "关闭用量明细" }).click();
  await dialog.waitFor({ state: "detached" });
  await today.click();
  await dialog.waitFor();
  assert.match(await dialog.innerText(), /model-1/);
  await page.mouse.click(10, 10);
  await dialog.waitFor({ state: "detached" });
  await page.mouse.move(1600, 900);
  await page.mouse.wheel(0, 1200);
  await assertFits(page);
  assert.deepEqual(errors, []);
  await context.close();

  for (const viewport of [
    { width: 1100, height: 825 },
    { width: 1280, height: 720 },
  ]) {
    const t = await openFixture(state, viewport);
    await assertFits(t.page);
    await t.page.getByRole("button", { name: "查看今日用量明细" }).click();
    await t.page.getByRole("dialog").waitFor();
    await assertFits(t.page);
    assert.deepEqual(t.errors, []);
    await t.context.close();
  }
  const clockFocus = structuredClone(state);
  clockFocus.focus = { phase: "work", startedAt: now - 18 * 60_000, endsAt: now + 7 * 60_000 };
  const clock = await openFixture(clockFocus, { tab: "clock" });
  const focusRail = clock.page.locator(".today-preview-focus");
  await focusRail.getByText("已专注", { exact: true }).waitFor();
  assert.match(await focusRail.innerText(), /18\s*分钟/);
  clock.send({
    type: "update",
    topic: "today:focus-rail",
    now,
    data: {
      ...clockFocus.focus,
      review: { status: "pending", startedAt: now - 12 * 60_000, endedAt: now },
    },
  });
  await focusRail.getByText("待确认", { exact: true }).waitFor();
  assert.match(await focusRail.innerText(), /12\s*分钟/);
  const clockTimer = clock.page.locator(".clock-focus");
  assert.match(await clockTimer.innerText(), /已专注 18 \/ 25 分钟/);
  clock.send({ type: "locked", locked: true, now });
  await focusRail.getByText("已专注", { exact: true }).waitFor();
  assert.match(await focusRail.innerText(), /18\s*分钟/);
  clock.send({
    type: "update",
    topic: "today:focus-rail",
    now,
    data: { phase: "break", startedAt: now - 3 * 60_000, endsAt: now + 2 * 60_000 },
  });
  await focusRail.getByText("已休息", { exact: true }).waitFor();
  assert.match(await focusRail.innerText(), /3\s*分钟/);
  assert.match(await clockTimer.innerText(), /已休息 3 \/ 5 分钟/);
  clock.send({ type: "update", topic: "today:focus-rail", now, data: state.focus });
  await clockTimer.waitFor({ state: "detached" });
  await focusRail.waitFor({ state: "detached" });
  clock.send({ type: "locked", locked: false, now });
  await clock.page.getByRole("button", { name: "锁定", exact: true }).waitFor();
  const actionBox = (p, name) => p.getByRole("button", { name, exact: true }).boundingBox();
  const refreshBox = await actionBox(clock.page, "刷新数据");
  const reloadBox = await actionBox(clock.page, "刷新页面");
  const lockBox = await actionBox(clock.page, "锁定");
  await clock.page.getByRole("button", { name: "刷新数据" }).click();
  await clock.page.getByText("已检查数据", { exact: true }).waitFor();
  assert.deepEqual(await actionBox(clock.page, "刷新页面"), reloadBox);
  assert.deepEqual(await actionBox(clock.page, "锁定"), lockBox);
  assert.equal(await clock.page.getByText(/更新于/).count(), 0);
  await assertFits(clock.page);
  await screenshot(clock.page, "clock-with-refresh-status");
  assert.deepEqual(clock.errors, []);
  await clock.context.close();

  const locked = await openFixture(clockFocus, { tab: "clock", locked: true });
  assert.match(await locked.page.locator(".clock-focus").innerText(), /已专注 18 \/ 25 分钟/);
  assert.match(await locked.page.locator(".today-preview-focus").innerText(), /18\s*分钟/);
  const disabledRefresh = locked.page.getByRole("button", { name: "刷新数据" });
  assert.ok(await disabledRefresh.isVisible());
  assert.ok(await disabledRefresh.isDisabled());
  assert.deepEqual(
    await disabledRefresh.evaluate((el) => {
      const style = getComputedStyle(el);
      return [style.borderTopStyle, style.textDecorationLine];
    }),
    ["dashed", "line-through"],
  );
  assert.deepEqual(await disabledRefresh.boundingBox(), refreshBox);
  await disabledRefresh.click({ force: true });
  assert.equal(await locked.page.locator(".rail-notice").textContent(), "");
  assert.deepEqual(await actionBox(locked.page, "刷新页面"), reloadBox);
  assert.deepEqual(await actionBox(locked.page, "解锁"), lockBox);
  await assertFits(locked.page);
  await screenshot(locked.page, "clock-locked");
  await locked.page.getByRole("link", { name: /LLM 用量/ }).click();
  assert.equal(new URL(locked.page.url()).pathname, "/");
  await Promise.all([
    locked.page.waitForEvent("load"),
    locked.page.getByRole("button", { name: "刷新页面" }).click(),
  ]);
  await locked.page.getByRole("button", { name: "解锁" }).click();
  const pinPad = locked.page.getByRole("dialog", { name: "输入解锁 PIN" });
  await pinPad.waitFor();
  assert.deepEqual(
    await locked.page
      .locator("#app > :is(.rail, main)")
      .evaluateAll((els) => els.map((el) => el.inert)),
    [true, true],
  );
  await locked.page.route("**/api/unlock", async (route) => {
    assert.equal(route.request().method(), "POST");
    await route.fulfill({ status: 403, body: "Rejected fixture" });
  });
  for (const digit of ["1", "2", "3", "4"])
    await pinPad.getByRole("button", { name: digit, exact: true }).click();
  await pinPad.getByRole("button", { name: "解锁" }).click();
  await pinPad.getByRole("status").filter({ hasText: "密码错误" }).waitFor();
  assert.equal(await locked.page.locator(".rail-notice").textContent(), "");
  await assertFits(locked.page);
  await screenshot(locked.page, "pin-error");
  await pinPad.getByRole("button", { name: "1", exact: true }).click();
  assert.equal(await pinPad.getByText("密码错误").count(), 0);
  await pinPad.getByRole("button", { name: "取消" }).click();
  await pinPad.waitFor({ state: "detached" });
  assert.deepEqual(locked.errors, []);
  await locked.context.close();

  const tasks = structuredClone(state);
  tasks.today.rows = Array.from({ length: 11 }, (_, i) => ({
    id: `task-${i + 1}`,
    title: i === TODAY_PAGE_ROWS - 1 ? "很长的任务标题".repeat(32) : `示例任务 ${i + 1}`,
    depth: i === 2 || i === 5 ? 1 : 0,
    parentId: i === 2 ? "task-2" : i === 5 ? "task-5" : undefined,
    childIds: i === 1 ? ["task-3"] : i === 4 ? ["task-6"] : undefined,
    projectName:
      i === TODAY_PAGE_ROWS - 1
        ? "很长的项目"
        : i === 3
          ? "Inbox"
          : i === 0 || i === 5
            ? "面板"
            : undefined,
    meta:
      i === TODAY_PAGE_ROWS - 1
        ? "#细节 ".repeat(32)
        : i === 0 || i === 5
          ? "#验收 @10-31"
          : undefined,
    scheduledAt: i === 5 ? now + 11 * 60_000 : null,
    when: i === 5 ? "18:11" : "",
    effort: i === 5 ? "1h30m/—" : "20m/1h",
  }));
  tasks.today.count = tasks.today.rows.length;
  tasks.today.plan = {
    scheduled: 14,
    validUntil: now + 86_400_000,
    estimate: { remainingMs: 80 * 60_000, unestimated: 2 },
  };
  tasks.todayStats = {
    ...health,
    stats: { validUntil: tasks.today.plan.validUntil, completed: 4, loggedMs: 135 * 60_000 },
  };
  tasks.tracker.current = { id: "task-3", title: "示例任务 3" };
  tasks.focus = { phase: "work", startedAt: now - 12 * 60_000, endsAt: now + 13 * 60_000 };
  const mounted = await openFixture(state, {
    tab: "clock",
    locked: true,
    manualFrames: true,
    tickingClock: true,
  });
  mounted.hello(await mounted.received("subscribe", 0));
  const face = mounted.page.locator(".clock-time");
  const offlineTime = await face.innerText();
  await mounted.disconnect();
  await mounted.page.getByText("⚠ 连接断开", { exact: true }).waitFor();
  await mounted.page.clock.fastForward(60_000);
  assert.notEqual(await face.innerText(), offlineTime);
  const resumed = await mounted.received("subscribe", 1);
  mounted.send({
    type: "hello",
    subscriptionId: resumed.subscriptionId,
    build: state.build,
    now,
    locked: false,
  });
  await mounted.page.getByRole("button", { name: "锁定", exact: true }).waitFor();
  assert.equal(mounted.counts().documents, 1);
  assert.deepEqual(mounted.errors, []);
  await mounted.context.close();

  const trustDir = await mkdtemp(join(tmpdir(), "mira-layout-"));
  try {
    await checkSsrRoutes(tasks, await openBrowserTrust(join(trustDir, "browser-trust.json")));
  } finally {
    await rm(trustDir, { recursive: true, force: true });
  }
  await checkStartRecency(tasks);
  await checkManualReconnect();
  await checkNavigation(tasks);
  const noJsToday = await openFixture(tasks, { tab: "today", js: false });
  assert.equal(TODAY_PAGE_ROWS, 8);
  const noJsLogged = noJsToday.page.locator('.today-footer .today-summary [data-metric="logged"]');
  assert.match(await noJsLogged.innerText(), /2h15m/);
  assert.match(await metricCopy(noJsLogged), /已记/);
  await assertTodayFooter(noJsToday.page);
  assert.equal(await noJsToday.page.locator(".today-list tbody tr").count(), TODAY_PAGE_ROWS);
  await noJsToday.context.close();

  const waiting = structuredClone(tasks);
  waiting.tracker.current = null;
  waiting.focus = {
    phase: "work",
    startedAt: now - 25 * 60_000,
    endsAt: now,
    waitingSince: now - 30_000,
  };
  const gap = await openFixture(waiting, { tab: "today" });
  const frozen = gap.page.locator(".focus-card");
  await frozen.getByText("等待下一项", { exact: true }).waitFor();
  assert.match(await frozen.innerText(), /24\s*\/ 25 分钟/);
  assert.doesNotMatch(await frozen.innerText(), /建议休息/);
  assert.match(await gap.page.locator(".today-preview-focus").innerText(), /24\s*分钟/);
  await assertFits(gap.page);
  await screenshot(gap.page, "today-waiting");
  gap.send({
    type: "update",
    topic: "today:focus",
    now: now + 30_000,
    data: {
      phase: "break",
      startedAt: waiting.focus.waitingSince,
      endsAt: waiting.focus.waitingSince + 300_000,
    },
  });
  await frozen.getByText("已休息", { exact: true }).waitFor();
  assert.match(await frozen.innerText(), /1\s*\/ 5 分钟/);
  assert.deepEqual(gap.errors, []);
  await gap.context.close();

  for (const viewport of [
    { width: 1100, height: 825 },
    { width: 1280, height: 720 },
  ]) {
    const scaled = await openFixture(tasks, { ...viewport, tab: "today" });
    await assertFits(scaled.page);
    assert.equal(await scaled.page.locator(".today-list tbody tr").count(), TODAY_PAGE_ROWS);
    const footer = await assertTodayFooter(scaled.page);
    await scaled.page.getByRole("button", { name: "稍后", exact: true }).click();
    await scaled.page
      .locator(".today-list tbody")
      .getByText("+面板 示例任务 6", { exact: true })
      .waitFor();
    assert.deepEqual(await assertTodayFooter(scaled.page), footer);
    await assertFits(scaled.page);
    assert.deepEqual(scaled.errors, []);
    await scaled.context.close();
  }
  const todayPage = await openFixture(tasks, { tab: "today" });
  const hero = todayPage.page.locator(".focus-card");
  const first = todayPage.page.locator(".today-list tbody tr").first();
  const before = await first.boundingBox();
  const taskRows = todayPage.page.locator(".today-list tbody tr");
  assert.equal(await taskRows.count(), TODAY_PAGE_ROWS);
  const footerBounds = await assertTodayFooter(todayPage.page);
  const footer = todayPage.page.locator(".today-footer");
  const summary = footer.locator(".today-summary");
  const metric = (id) => summary.locator(`[data-metric="${id}"]`);
  const summaryText = await summary.innerText();
  assert.match(await metric("remaining").locator("dd").innerText(), /^\s*11\s*\/\s*14\s*项\s*$/);
  const remainingTerm = metric("remaining").locator("dt");
  assert.match(await remainingTerm.ariaSnapshot(), /剩余/);
  const label = remainingTerm.getByText("剩余", { exact: true });
  assert.ok(await label.isVisible());
  assert.ok((await label.boundingBox()).width > 24);
  assert.match(await metricCopy(metric("logged")), /已记/);
  assert.match(await metric("logged").innerText(), /2h15m/);
  assert.match(await metricCopy(metric("estimate")), /预计剩余/);
  assert.match(await metric("estimate").innerText(), /1h20m/);
  assert.match(await metric("estimate").innerText(), /2\s*项未估时/);
  const countSize = (digits) =>
    metric("remaining")
      .getByText(digits)
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  assert.ok((await countSize(/\b11\b/)) > (await countSize(/\b14\b/)));
  assert.equal(await first.locator(".today-effort").innerText(), "20m/1h");
  const taskTitle = first.locator(".today-title span").first();
  const taskMeta = first.locator(".today-task-meta");
  assert.equal(await taskTitle.innerText(), "+面板 示例任务 1");
  assert.equal(await taskMeta.innerText(), "#验收 @10-31");
  const inbox = taskRows.nth(3).locator(".today-title");
  assert.equal(await inbox.locator("span").first().innerText(), "示例任务 4");
  assert.equal(await inbox.locator(".today-task-meta").count(), 0);
  async function assertTaskControlsAligned(rows) {
    const offsets = await rows.evaluateAll((rows) => {
      const center = (el) => {
        const { top, height } = el.getBoundingClientRect();
        return top + height / 2;
      };
      return rows.flatMap((row) => {
        return Array.from(
          row.querySelectorAll(".today-task-name, td:first-child > *, .today-control button"),
          (el) => Math.abs(center(el) - center(row)),
        );
      });
    });
    assert.ok(
      offsets.length && offsets.every((offset) => offset <= 1),
      `Task control offsets: ${offsets}`,
    );
    for (const meta of await rows.locator(".today-task-meta").all()) {
      assert.ok(
        await meta.evaluate((el) => {
          const bounds = el.getBoundingClientRect();
          return (
            bounds.top > el.previousElementSibling.getBoundingClientRect().bottom &&
            bounds.bottom < el.closest("tr").getBoundingClientRect().bottom
          );
        }),
        "Tags must fit between the centered title and the row divider",
      );
    }
  }
  await assertTaskControlsAligned(taskRows);
  assert.equal(await taskMeta.evaluate((el) => getComputedStyle(el).color), "rgb(102, 102, 102)");
  assert.equal(await taskRows.nth(5).locator(".today-when").innerText(), "18:11");
  assert.equal(await taskRows.nth(5).locator(".today-effort").innerText(), "1h30m/—");
  const heights = await taskRows.evaluateAll((rows) =>
    rows.map((row) => row.getBoundingClientRect().height),
  );
  assert.ok(heights.every((height) => height >= 110));
  assert.ok(Math.max(...heights) - Math.min(...heights) <= 1);
  const last = await taskRows.last().boundingBox();
  const list = await todayPage.page.locator(".today-list").boundingBox();
  assert.ok(last.y + last.height <= footerBounds.y + 1);
  const controls = footer.locator(".today-controls");
  const pager = controls.getByRole("navigation", { name: "翻页" });
  const pagerBounds = await pager.boundingBox();
  const previousPage = pager.getByRole("button", { name: "上一页", exact: true });
  const nextPageButton = pager.getByRole("button", { name: "下一页", exact: true });
  await assertPager(controls, true, false);
  assert.equal((await first.getByRole("button").first().boundingBox()).height, 44);
  const heroBounds = await hero.boundingBox();
  assert.equal(heroBounds.height, 500);
  assert.equal(list.y - (heroBounds.y + heroBounds.height), 12);
  assert.match(await hero.innerText(), /12\s*\/ 25 分钟[\s\S]*示例任务 3/);
  const number = hero.locator(".focus-number");
  const numberRect = await number.boundingBox();
  const metaRect = await hero.locator(".focus-meta").boundingBox();
  const restRect = await hero.getByRole("button", { name: "休息一下", exact: true }).boundingBox();
  assert.equal(await number.evaluate((el) => getComputedStyle(el).fontSize), "260px");
  assert.ok(numberRect.y + numberRect.height <= metaRect.y);
  assert.ok(restRect.x >= numberRect.x + numberRect.width && restRect.y < numberRect.y);
  assert.equal(restRect.height, 56);
  assert.equal(await todayPage.page.locator(".today-list h2").count(), 0);
  assert.match(await todayPage.page.locator('.rail a[href="/today"]').innerText(), /11\s*项/);
  assert.equal(await todayPage.page.getByText("即将开始", { exact: true }).count(), 0);
  await assertFits(todayPage.page);
  await screenshot(todayPage.page, "today-no-reminder");
  todayPage.send({ type: "update", topic: "today:focus", now: now + 60_000, data: tasks.focus });
  await todayPage.page.getByText("即将开始", { exact: true }).waitFor();
  assert.equal(await hero.getByRole("button").count(), 4);
  await assertFits(todayPage.page);
  assert.deepEqual(await first.boundingBox(), before);
  assert.equal((await hero.boundingBox()).height, 500);
  await screenshot(todayPage.page, "today-with-reminder");
  await nextPageButton.click();
  assert.match(await first.innerText(), new RegExp(`示例任务 ${TODAY_PAGE_ROWS + 1}`));
  assert.deepEqual(await footer.boundingBox(), footerBounds);
  assert.equal(await taskRows.count(), tasks.today.rows.length - TODAY_PAGE_ROWS);
  const shortRowHeight = (await first.boundingBox()).height;
  assert.ok(shortRowHeight <= before.height + 1);
  assert.equal((await first.boundingBox()).y, before.y);
  assert.equal(await summary.innerText(), summaryText);
  assert.deepEqual(await pager.boundingBox(), pagerBounds);
  await assertPager(controls, false, true);
  await assertFits(todayPage.page);
  await screenshot(todayPage.page, "today-last-page");
  await previousPage.click();
  await todayPage.page.route("**/api/today/tasks/task-2/done", (route) =>
    route.fulfill({ status: 502, json: { result: "unavailable" } }),
  );
  await todayPage.page.getByRole("button", { name: "完成 示例任务 2", exact: true }).click();
  await todayPage.page.getByText("操作失败，请检查 SP", { exact: true }).waitFor();
  assert.ok(
    await todayPage.page.getByRole("button", { name: "完成 示例任务 2", exact: true }).isEnabled(),
  );
  await todayPage.page.clock.install({ time: now });
  const { promise: reply, resolve: confirm } = Promise.withResolvers();
  await todayPage.page.route("**/api/today/tasks/task-1/done", async (route) => {
    assert.equal(route.request().headers()["x-panel-write"], "1");
    await reply;
    await route.fulfill({ json: { result: "ok", undoToken: "expiry-fixture" } });
  });
  await todayPage.page.getByRole("button", { name: "完成 示例任务 1", exact: true }).click();
  const after = {
    ...tasks.today,
    count: 1,
    rows: [tasks.today.rows[1]],
    plan: { ...tasks.today.plan, estimate: { remainingMs: 600_000, unestimated: 0 } },
  };
  await nextPageButton.click();
  todayPage.send({ type: "update", topic: "today:full", now, data: after });
  await metric("estimate").getByText("10m", { exact: true }).waitFor();
  await assertPager(controls, true, true);
  todayPage.send({
    type: "update",
    topic: "today:stats",
    now,
    data: {
      ...tasks.todayStats,
      stale: true,
      stats: { ...tasks.todayStats.stats, loggedMs: 150 * 60_000 },
    },
  });
  await metric("logged").getByText("2h30m", { exact: true }).waitFor();
  assert.match(await metricCopy(metric("logged")), /陈旧|过期/);
  for (const id of ["remaining", "estimate"])
    assert.doesNotMatch(await metricCopy(metric(id)), /陈旧|过期/);
  await todayPage.page
    .locator('.rail a[href="/today"] .today-preview-count')
    .getByText(/^1\s*项$/)
    .waitFor();
  assert.equal(await taskRows.count(), 2);
  assert.equal(await first.getByRole("img", { name: "正在提交 示例任务 1" }).innerText(), "…");
  await assertTaskControlsAligned(taskRows);
  confirm();
  const checked = first.getByRole("button", { name: "撤销完成 示例任务 1" });
  await checked.waitFor();
  assert.equal(await first.getByRole("button").count(), 1);
  await todayPage.page.clock.fastForward(14_000);
  assert.equal(await checked.innerText(), "✓");
  await screenshot(todayPage.page, "today-completed-grace");
  await todayPage.page.clock.fastForward(1_000);
  await checked.waitFor({ state: "detached" });
  assert.equal(await taskRows.count(), 1);
  assert.match(await first.innerText(), /示例任务 2/);
  let pauseWrites = 0;
  const pauseAt = tasks.focus.endsAt + 2 * 60_000;
  const rest = {
    phase: "break",
    startedAt: pauseAt,
    endsAt: pauseAt + 5 * 60_000,
  };
  await todayPage.page.route("**/api/today/pause", async (route) => {
    pauseWrites++;
    assert.equal(route.request().method(), "POST");
    assert.equal(route.request().headers()["x-panel-write"], "1");
    todayPage.send({
      type: "update",
      topic: "today:tracker",
      now: pauseAt,
      data: { ...health, current: null },
    });
    todayPage.send({ type: "update", topic: "today:focus", now: pauseAt, data: rest });
    await route.fulfill({ json: { result: "ok" } });
  });
  todayPage.send({ type: "update", topic: "today:focus", now: pauseAt, data: tasks.focus });
  await hero.getByText("建议休息", { exact: true }).waitFor();
  assert.match(await number.innerText(), /27\s*\/ 25 分钟/);
  assert.match(await hero.innerText(), /正在计时：示例任务 3/);
  assert.equal(pauseWrites, 0);
  await screenshot(todayPage.page, "today-advisory-overtime");
  await hero.getByRole("button", { name: "休息一下", exact: true }).click();
  await hero.getByText("已休息", { exact: true }).waitFor();
  assert.equal(pauseWrites, 1);
  todayPage.send({ type: "update", topic: "today:focus", now: rest.endsAt, data: rest });
  await hero.getByText("可以开始下一轮", { exact: true }).waitFor();
  assert.match(await number.innerText(), /5\s*\/ 5 分钟/);
  assert.equal(pauseWrites, 1);
  assert.equal(await hero.getByRole("button").count(), 0);
  let startWrites = 0;
  await todayPage.page.route("**/api/today/tasks/task-2/start", async (route) => {
    startWrites++;
    assert.equal(route.request().headers()["x-panel-write"], "1");
    assert.equal(route.request().method(), "POST");
    todayPage.send({
      type: "update",
      topic: "today:tracker",
      now: rest.endsAt,
      data: { ...health, current: { id: "task-2", title: "示例任务 2" } },
    });
    todayPage.send({
      type: "update",
      topic: "today:focus",
      now: rest.endsAt,
      data: { phase: "work", startedAt: rest.endsAt, endsAt: rest.endsAt + 25 * 60_000 },
    });
    await route.fulfill({ json: { result: "ok" } });
  });
  assert.equal(startWrites, 0);
  await todayPage.page.getByRole("button", { name: "计时 示例任务 2", exact: true }).click();
  await hero.getByText("正在计时：示例任务 2", { exact: true }).waitFor();
  assert.match(await number.innerText(), /0\s*\/ 25 分钟/);
  assert.equal(startWrites, 1);
  await todayPage.disconnect();
  await todayPage.page.getByText("⚠ 连接断开", { exact: true }).waitFor();
  assert.equal(
    await todayPage.page.getByRole("button", { name: "完成 示例任务 2", exact: true }).isDisabled(),
    true,
  );
  await todayPage.page.getByText("⚠ 连接断开", { exact: true }).waitFor({ state: "detached" });
  assert.deepEqual(todayPage.errors, []);
  await todayPage.context.close();

  // Undo from the same row after paging away and back. A push restoring the
  // row before the POST replies must not duplicate it or re-enable writes.
  const undoFixture = await openFixture(tasks, { tab: "today" });
  const undoPage = undoFixture.page;
  const completeFirst = undoPage.getByRole("button", { name: "完成 示例任务 1", exact: true });
  const undoFirst = undoPage.getByRole("button", { name: "撤销完成 示例任务 1", exact: true });
  const pushToday = (data) => undoFixture.send({ type: "update", topic: "today:full", now, data });
  const { promise: undoPending, resolve: acknowledgeUndo } = Promise.withResolvers();
  let undoWrites = 0;
  await undoPage.route("**/api/today/tasks/task-1/done", async (route) => {
    pushToday({ ...tasks.today, count: tasks.today.count - 1, rows: tasks.today.rows.slice(1) });
    await route.fulfill({ json: { result: "ok", undoToken: "undo-fixture" } });
  });
  await undoPage.route("**/api/today/tasks/task-1/undo-done", async (route) => {
    undoWrites++;
    assert.equal(route.request().method(), "POST");
    assert.equal(route.request().headers()["x-panel-write"], "1");
    assert.deepEqual(route.request().postDataJSON(), { undoToken: "undo-fixture" });
    pushToday(tasks.today);
    await undoPending;
    await route.fulfill({ json: { result: "ok" } });
  });
  await undoPage.clock.install({ time: now });
  await completeFirst.click();
  await undoFirst.waitFor();
  await undoPage.getByRole("button", { name: "下一页" }).click();
  await undoPage.clock.fastForward(10_000);
  await undoPage.getByRole("button", { name: "上一页" }).click();
  await undoFirst.click();
  await undoPage.getByRole("img", { name: "正在撤销 示例任务 1" }).waitFor();
  await undoPage.clock.fastForward(5_000);
  assert.equal(await completeFirst.count(), 0);
  acknowledgeUndo();
  await completeFirst.waitFor();
  assert.equal(await undoPage.getByText("+面板 示例任务 1", { exact: true }).count(), 1);
  assert.equal(await undoFirst.count(), 0);
  assert.equal(undoWrites, 1);
  // A stale receipt must not turn the locally held row into a real task.
  await undoPage.route("**/api/today/tasks/task-1/undo-done", (route) =>
    route.fulfill({ status: 409, json: { result: "undo-conflict" } }),
  );
  await completeFirst.click();
  await undoFirst.click();
  await undoPage.getByText("已无法撤销，请查看 SP", { exact: true }).waitFor();
  assert.equal(await completeFirst.count(), 0);
  assert.equal(await undoPage.getByText("+面板 示例任务 1", { exact: true }).count(), 0);
  assert.deepEqual(undoFixture.errors, []);
  await undoFixture.context.close();

  for (const count of [0, TODAY_PAGE_ROWS - 1, TODAY_PAGE_ROWS]) {
    const fixture = structuredClone(tasks);
    fixture.today.rows = fixture.today.rows.slice(0, count);
    fixture.today.count = count;
    if (count === 0) {
      fixture.today.plan = {
        ...fixture.today.plan,
        scheduled: 0,
        estimate: { remainingMs: 0, unestimated: 0 },
      };
      fixture.todayStats.stats = { ...fixture.todayStats.stats, completed: 0, loggedMs: 0 };
    }
    const view = await openFixture(fixture, { tab: "today" });
    const rows = view.page.locator(".today-list tbody tr");
    assert.equal(await rows.count(), Math.max(count, 1));
    assert.equal((await rows.first().boundingBox()).y, before.y);
    const fixtureFooter = view.page.locator(".today-footer");
    assert.deepEqual(await assertTodayFooter(view.page), footerBounds);
    await assertPager(fixtureFooter.locator(".today-controls"), true, true);
    if (count < TODAY_PAGE_ROWS) {
      assert.equal((await rows.first().boundingBox()).height, shortRowHeight);
      if (count === 0) {
        assert.equal(await rows.first().innerText(), "暂无待办");
        assert.match(
          await fixtureFooter.locator('[data-metric="remaining"]').innerText(),
          /0\s*\/\s*0\s*项/,
        );
        for (const id of ["logged", "estimate"])
          assert.match(await fixtureFooter.locator(`[data-metric="${id}"]`).innerText(), /\b0m\b/);
      }
    } else {
      assert.deepEqual(await rows.last().boundingBox(), last);
    }
    await assertFits(view.page);
    assert.deepEqual(view.errors, []);
    await view.context.close();
  }

  const footerExample = structuredClone(tasks);
  footerExample.today.rows = Array.from({ length: 19 }, (_, i) => ({
    id: `task-${i + 1}`,
    title: `示例任务 ${i + 1}`,
    depth: 0,
    scheduledAt: null,
    when: "",
    effort: i < 17 ? "0m/5m" : "0m/—",
  }));
  footerExample.today.count = footerExample.today.rows.length;
  footerExample.today.plan.scheduled = 26;
  footerExample.today.plan.estimate = { remainingMs: 85 * 60_000, unestimated: 2 };
  const footerPreview = await openFixture(footerExample, { tab: "today" });
  assert.match(
    await footerPreview.page.locator('.today-footer [data-metric="remaining"]').innerText(),
    /19\s*\/\s*26\s*项/,
  );
  await assertFits(footerPreview.page);
  await screenshot(footerPreview.page, "today-footer");
  assert.deepEqual(footerPreview.errors, []);
  await footerPreview.context.close();

  const minute = 60_000;
  const wideMetrics = structuredClone(tasks);
  wideMetrics.today.count = 1234;
  wideMetrics.today.plan.scheduled = 4321;
  wideMetrics.today.plan.estimate = { remainingMs: (123 * 60 + 45) * 60_000, unestimated: 123 };
  const widthCheck = await openFixture(wideMetrics, { tab: "today", width: 1100, height: 825 });
  await assertFits(widthCheck.page);
  await assertTodayFooter(widthCheck.page);
  const wideSummary = widthCheck.page.locator(".today-footer .today-summary");
  assert.match(
    await wideSummary.locator('[data-metric="remaining"]').innerText(),
    /1,234\s*\/\s*4,321\s*项/,
  );
  const wideEstimate = wideSummary.locator('[data-metric="estimate"]');
  assert.match(await wideEstimate.innerText(), /123h45m/);
  assert.match(await metricCopy(wideEstimate), /123\s*项未估时/);
  assert.deepEqual(widthCheck.errors, []);
  await widthCheck.context.close();

  const planning = structuredClone(state);
  const manualRows = tasks.today.rows.map((row) => ({ ...row, scheduledAt: null, when: "" }));
  const futureRows = Array.from({ length: 12 }, (_, i) => {
    const minutes = i < 2 ? i + 11 : i + 38;
    return {
      id: `ahead-${i + 1}`,
      title: i === 0 ? `预约 1 ${"很长的任务标题".repeat(32)}` : `预约 ${i + 1}`,
      depth: 0,
      scheduledAt: now + minutes * minute,
      when: `18:${minutes}`,
      projectName: i === 0 ? "很长的项目" : "规划",
      meta: i === 0 ? "#标签 @11-01 ".repeat(32) : "#稍后 @11-01",
      effort: "0m/30m",
    };
  });
  const planningRows = [...manualRows, ...futureRows];
  planning.today = { ...health, count: planningRows.length, rows: planningRows };
  const planner = await openFixture(planning, { tab: "today" });
  const plannerPage = planner.page;
  const plannerFooter = plannerPage.locator(".today-footer");
  const plannerControls = plannerFooter.locator(".today-controls");
  const todo = plannerControls.getByRole("button", { name: "待办", exact: true });
  const later = plannerControls.getByRole("button", { name: "稍后", exact: true });
  const nextPage = plannerControls.getByRole("button", { name: "下一页", exact: true });
  for (const id of ["remaining", "logged", "estimate"])
    assert.match(await plannerFooter.locator(`[data-metric="${id}"]`).innerText(), /—/);
  const reminder = plannerPage.locator(".focus-reminder-copy");
  const startNow = plannerPage.getByRole("button", { name: "立刻开始", exact: true });
  const snooze = plannerPage.getByRole("button", { name: "推迟 15 分钟", exact: true });
  const clearTime = plannerPage.getByRole("button", { name: "取消时间", exact: true });
  const nextMain = plannerPage.locator(".today-list tbody tr").first();
  const plannerCount = plannerPage.locator('.rail a[href="/today"] .today-preview-count');
  const updatePlanning = (rows, at) =>
    planner.send({
      type: "update",
      topic: "today:full",
      now: at,
      data: { ...planning.today, count: rows.length, rows },
    });
  const expectSchedulePost = (route, scheduledAt) => {
    const req = route.request();
    assert.equal(req.method(), "POST");
    assert.equal(req.headers()["x-panel-write"], "1");
    assert.equal(req.headers()["content-type"], "application/json");
    assert.deepEqual(req.postDataJSON(), { scheduledAt });
  };

  assert.equal(await todo.getAttribute("aria-pressed"), "true");
  assert.equal(await later.getAttribute("aria-pressed"), "false");
  await assertPager(plannerControls, true, false);
  await nextPage.click();
  await assertPager(plannerControls, false, true);
  assert.match(await nextMain.innerText(), new RegExp(`示例任务 ${TODAY_PAGE_ROWS + 1}`));
  await later.click();
  assert.equal(await later.getAttribute("aria-pressed"), "true");
  assert.equal(await todo.getAttribute("aria-pressed"), "false");
  await assertPager(plannerControls, true, false);
  assert.match(
    await nextMain.locator(".today-title span").first().innerText(),
    /^\+很长的项目 预约 1 /,
  );
  assert.match(await nextMain.locator(".today-task-meta").innerText(), /^#标签 @11-01/);
  assert.equal(await nextMain.locator(".today-when").innerText(), "18:11");
  await assertFits(plannerPage);
  await screenshot(plannerPage, "today-later");
  await nextPage.click();
  assert.match(await nextMain.innerText(), new RegExp(`预约 ${TODAY_PAGE_ROWS + 1}`));
  await todo.click();
  await assertPager(plannerControls, false, true);
  assert.match(await nextMain.innerText(), new RegExp(`示例任务 ${TODAY_PAGE_ROWS + 1}`));

  updatePlanning(planningRows, now + minute);
  await reminder.getByText("即将开始", { exact: true }).waitFor();
  assert.match(await reminder.innerText(), /10 分钟后 · 18:11 预约 1/);
  assert.doesNotMatch(await reminder.innerText(), /另有/);
  const dueAt = futureRows[0].scheduledAt;
  const snoozeAt = futureRows[1].scheduledAt;
  updatePlanning(planningRows, dueAt);
  await reminder.getByText("已到开始时间", { exact: true }).waitFor();
  assert.match(await reminder.innerText(), /18:11 预约 1[\s\S]*另有 1 项/);
  await later.click();
  await assertPager(plannerControls, false, true);
  assert.match(await nextMain.innerText(), new RegExp(`预约 ${TODAY_PAGE_ROWS + 1}`));
  await assertFits(plannerPage);
  await screenshot(plannerPage, "today-due-reminder");
  updatePlanning(planningRows, snoozeAt);

  let snoozeAttempts = 0;
  const snoozeAck = Promise.withResolvers();
  await plannerPage.route("**/api/today/tasks/ahead-1/snooze", async (route) => {
    expectSchedulePost(route, dueAt);
    if (++snoozeAttempts === 1) {
      await route.fulfill({ status: 409, json: { result: "schedule-conflict" } });
      return;
    }
    await snoozeAck.promise;
    await route.fulfill({ json: { result: "ok" } });
  });
  await snooze.click();
  await plannerPage.getByText("计划时间已更改，请核对 SP", { exact: true }).waitFor();
  assert.match(await reminder.innerText(), /18:11 预约 1/);
  await snooze.click();
  assert.ok(await startNow.isDisabled());
  assert.ok(await snooze.isDisabled());
  assert.ok(await clearTime.isDisabled());
  assert.match(await reminder.innerText(), /18:11 预约 1/);
  snoozeAck.resolve();
  await plannerPage.waitForFunction(
    () => !document.querySelector(".focus-reminder-actions button").disabled,
  );
  // HTTP success alone doesn't move or clear the reminder; the WS snapshot does.
  assert.match(await reminder.innerText(), /18:11 预约 1/);
  assert.equal(snoozeAttempts, 2);
  const resumedAt = snoozeAt + 15 * minute;
  const snoozedRows = planningRows.map((row) =>
    row.id === "ahead-1"
      ? { ...row, scheduledAt: resumedAt, when: "18:27", reminderSuppressed: "until-due" }
      : row,
  );
  updatePlanning(snoozedRows, snoozeAt);
  await reminder.getByText(/18:12 预约 2/).waitFor();

  const clearedRows = snoozedRows.map((row) =>
    row.id === "ahead-2" ? { ...row, scheduledAt: null, when: "" } : row,
  );
  const clearAck = Promise.withResolvers();
  await plannerPage.route("**/api/today/tasks/ahead-2/clear-time", async (route) => {
    expectSchedulePost(route, snoozeAt);
    updatePlanning(clearedRows, snoozeAt);
    await clearAck.promise;
    await route.fulfill({ json: { result: "ok" } });
  });
  await clearTime.click();
  await clearTime.waitFor({ state: "detached" });
  assert.ok(await nextMain.getByRole("button", { name: /^完成 / }).isDisabled());
  clearAck.resolve();
  await todo.click();
  await assertPager(plannerControls, false, true);
  const clearedRow = plannerPage.getByRole("button", { name: "完成 预约 2", exact: true });
  await clearedRow.waitFor();
  await plannerPage.waitForFunction(
    () => !document.querySelector('[aria-label="完成 预约 2"]').disabled,
  );
  const shortened = clearedRows.slice(0, manualRows.length + 1 + TODAY_PAGE_ROWS);
  updatePlanning(shortened, resumedAt - 1);
  await plannerCount.getByText(new RegExp(`^${shortened.length}\\s*项$`)).waitFor();
  assert.equal(await reminder.innerText(), "");
  updatePlanning(clearedRows, resumedAt);
  await reminder.getByText(/18:27 预约 1/).waitFor();
  await later.click();
  await assertPager(plannerControls, true, false);
  assert.equal(await nextMain.locator(".today-when").innerText(), "18:27");
  await assertFits(plannerPage);

  let startAttempts = 0;
  await plannerPage.route("**/api/today/tasks/ahead-1/start", async (route) => {
    assert.equal(route.request().method(), "POST");
    assert.equal(route.request().headers()["x-panel-write"], "1");
    if (++startAttempts === 1) {
      await route.fulfill({ status: 409, json: { result: "busy" } });
      return;
    }
    planner.send({
      type: "update",
      topic: "today:tracker",
      now: resumedAt,
      data: { ...health, current: { id: "ahead-1", title: futureRows[0].title } },
    });
    await route.fulfill({ json: { result: "ok" } });
  });
  await startNow.click();
  await plannerPage.getByText("另一操作正在处理", { exact: true }).waitFor();
  assert.equal(await later.getAttribute("aria-pressed"), "true");
  assert.match(await reminder.innerText(), /18:27 预约 1/);
  await startNow.click();
  await nextMain.getByText("计时中", { exact: true }).waitFor();
  assert.match(await nextMain.innerText(), /预约 1 /);
  assert.equal(await todo.getAttribute("aria-pressed"), "true");
  await assertPager(plannerControls, true, false);
  assert.doesNotMatch(await reminder.innerText(), /18:27 预约 1/);
  // This fixture lacks a workday boundary: promote now, but do not persist the order.
  assert.equal(
    await plannerPage.evaluate(() => localStorage.getItem("mira-panel:today:recent-starts")),
    null,
  );
  assert.deepEqual(planner.errors, []);
  await planner.context.close();

  const absence = structuredClone(tasks);
  absence.tracker.current = null;
  absence.focus = {
    ...state.focus,
    review: {
      startedAt: now - 18 * 60_000,
      endedAt: now,
      status: "pending",
      taskTitle: "离开前的任务",
      canCredit: true,
    },
  };
  const returnPage = await openFixture(absence, { tab: "today" });
  const review = returnPage.page.locator(".focus-review");
  await review.getByRole("heading", { name: "锁屏时段", exact: true }).waitFor();
  assert.match(await review.innerText(), /18\s*分钟[^\n]*离开前的任务/);
  assert.equal(await review.locator("p").count(), 1);
  assert.equal(await review.getByRole("button").count(), 2);
  const credit = review.getByRole("button", { name: "补记并继续原任务", exact: true });
  const ignore = review.getByRole("button", { name: "忽略", exact: true });
  assert.equal(await credit.isEnabled(), true);
  assert.equal(await ignore.isEnabled(), true);
  const creditBounds = await credit.boundingBox();
  const ignoreBounds = await ignore.boundingBox();
  assert.equal(creditBounds.y, ignoreBounds.y);
  assert.ok(creditBounds.x + creditBounds.width < ignoreBounds.x);
  assert.equal(creditBounds.height, 44);
  assert.equal(ignoreBounds.height, 44);
  assert.match(
    await returnPage.page.locator(".today-preview-focus").innerText(),
    /18\s*分钟\s*待确认/,
  );
  assert.deepEqual(
    await returnPage.page.locator(".today-list tbody tr").first().boundingBox(),
    before,
  );
  assert.equal((await returnPage.page.locator(".focus-card").boundingBox()).height, 500);
  await assertFits(returnPage.page);
  await screenshot(returnPage.page, "today-lock-review");
  const decisions = [];
  await returnPage.page.route("**/api/today/review", async (route) => {
    const req = route.request();
    assert.equal(req.method(), "POST");
    assert.equal(req.headers()["x-panel-write"], "1");
    const body = req.postDataJSON();
    assert.deepEqual(Object.keys(body).sort(), ["decision", "startedAt"]);
    assert.equal(body.startedAt, absence.focus.review.startedAt);
    decisions.push(body.decision);
    if (body.decision === "credit") {
      returnPage.send({
        type: "update",
        topic: "today:focus",
        now,
        data: {
          ...absence.focus,
          review: { ...absence.focus.review, status: "check-sp", canCredit: false },
        },
      });
      await route.fulfill({ status: 409, json: { result: "credit-conflict" } });
    } else {
      returnPage.send({ type: "update", topic: "today:focus", now, data: state.focus });
      await route.fulfill({ json: { result: "ok" } });
    }
  });
  await credit.click();
  await review.getByRole("heading", { name: "计时待核对", exact: true }).waitFor();
  await returnPage.page.getByText("无法补记，请核对 SP", { exact: true }).waitFor();
  assert.equal(await credit.isDisabled(), true);
  assert.equal(await ignore.isEnabled(), true);
  await ignore.click();
  await review.waitFor({ state: "detached" });
  assert.deepEqual(decisions, ["credit", "ignore"]);
  assert.deepEqual(returnPage.errors, []);
  await returnPage.context.close();

  const todayNoJs = await openFixture(tasks, { tab: "today", js: false });
  assert.match(
    await todayNoJs.page.locator("main").innerText(),
    /已专注[\s\S]*\+面板 示例任务 1\s+#验收 @10-31/,
  );
  assert.equal(
    await todayNoJs.page
      .getByRole("button", { name: "待办", exact: true })
      .getAttribute("aria-pressed"),
    "true",
  );
  await assertFits(todayNoJs.page);
  await todayNoJs.context.close();

  for (const variant of ["missing", "stale", "full", "zero", "no-week", "long-names"]) {
    const s = structuredClone(state);
    if (variant === "missing") {
      Object.assign(s.glm, {
        fiveHour: null,
        weekly: null,
        mcp: null,
        usage: null,
        fetchedAt: "—",
      });
      s.glm.usageHealth.fetchedAt = "—";
      Object.assign(s.deepseek, { balance: null, fetchedAt: "—" });
      Object.assign(s.tavily, { usage: null, fetchedAt: "—" });
      Object.assign(s.codex, {
        primary: null,
        secondary: null,
        creditsBalance: null,
        resetCredits: null,
        fetchedAt: "—",
      });
    } else if (variant === "stale") {
      s.glm.stale = s.codex.stale = true;
    } else if (variant === "full" || variant === "zero") {
      const pct = variant === "full" ? 100 : 0;
      s.glm.fiveHour.pct =
        s.glm.weekly.pct =
        s.codex.primary.usedPct =
        s.codex.secondary.usedPct =
          pct;
    } else if (variant === "no-week") {
      s.glm.weekly = s.codex.secondary = null;
    } else {
      s.glm.usage.models.forEach((m) => {
        m.name = "long-model-name-".repeat(16);
      });
    }
    const t = await openFixture(s);
    await assertFits(t.page);
    if (variant === "zero" || variant === "full") {
      const bars = await t.page.locator(".llm-card .bar").evaluateAll((tracks) =>
        tracks.map((track) => {
          const box = track.getBoundingClientRect();
          const fill = track.firstElementChild.getBoundingClientRect();
          return [box.height, fill.height, fill.y - box.y, fill.width, box.width];
        }),
      );
      assert.equal(bars.length, 2);
      for (const [height, fillHeight, inset, fillWidth, width] of bars) {
        assert.deepEqual([height, fillHeight, inset], [28, 20, 4]);
        assert.equal(fillWidth, variant === "zero" ? 0 : width - 2 * inset);
      }
    }
    if (variant === "long-names") {
      await t.page.getByRole("button", { name: "查看今日用量明细" }).click();
      await t.page.getByRole("dialog").waitFor();
      await assertFits(t.page);
    }
    if (variant === "missing") {
      assert.equal(await t.page.getByRole("button", { name: /查看.*明细/ }).count(), 0);
      assert.equal(await t.page.getByText(/更新于 —/).count(), 5);
    }
    assert.deepEqual(t.errors, []);
    await t.context.close();
  }
  const noJs = await openFixture(state, { js: false });
  assert.match(await noJs.page.locator(".llm-card").first().innerText(), /后重置/);
  assert.match(await noJs.page.locator(".llm-card").nth(1).innerText(), /更新于 18:00/);
  await assertFits(noJs.page);
  await noJs.context.close();
  console.log(
    `Panel browser acceptance passed (${checks} layout checks; route history, cache replay, lock, PIN, tasks, dialogs and concurrent SSR).`,
  );
} finally {
  await browser.close();
}
