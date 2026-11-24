// The Hono application: response headers, route table and error handling,
// ported from the previous server.mjs. Page rendering is injected via deps
// because it differs between dev (vite ssrLoadModule) and prod (the built
// entry-server bundle). The hub likewise arrives via deps so each entry
// binds it to its own build id.

import { Hono } from "hono";
import type { Context } from "hono";

import type { PanelState, TabId } from "@mira-panel/shared";

import { browserGate } from "./browserGate.ts";
import { trustCookie, type BrowserTrust } from "./browserTrust.ts";
import { validScheduledAt, validTaskId } from "./data/superProductivity.ts";
import { IDLE_FOCUS, type FocusController, type TaskAction } from "./focus.ts";
import type { Hub } from "./hub.ts";
import type { LockModule } from "./lock.ts";
import { panelSecret } from "./secrets.ts";
import { serveStatic, type StaticResult } from "./staticFiles.ts";
import { stateFor } from "./state.ts";
import type { ClientViewport } from "./viewport.ts";

export type RenderPage = (
  tab: TabId,
  state: PanelState,
  locked: boolean,
  pinConfigured: boolean,
) => Promise<string>;

export interface AppDeps {
  build: string;
  hub: Hub;
  focus: Pick<FocusController, "execute" | "leave" | "returned">;
  /** Server-authoritative lock: the single seam pages, the write route and
   *  the hub cadence all read. */
  lock: LockModule;
  trust: BrowserTrust;
  /** Undefined when the web bundle is missing -> pages answer 503. */
  renderPage?: RenderPage;
  /** Searched in order for the static fallback. */
  staticRoots: string[];
  clientInfo: () => ClientViewport | null;
}

function toArrayBuffer(body: Uint8Array | string): ArrayBuffer | string {
  if (typeof body === "string") return body;
  return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();
  let unlockGeneration = 0;
  const returned = () => {
    unlockGeneration++;
    void deps.focus.returned();
  };
  deps.lock.onUnlock(returned);
  if (!deps.lock.isLocked()) returned();

  // Strip response bodies from HEAD: the old send() wrote the Content-Length
  // of the GET body but an empty payload, and curl -I / watchdogs rely on it.
  app.use("*", async (c, next) => {
    await next();
    if (c.req.method === "HEAD") {
      c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
    }
  });

  // Every response carries the old send() headers — assets included.
  app.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  // Public endpoints must finish before the default-deny admission middleware.
  app.get("/healthz", (c) => c.text("ok\n"));
  const pinWrite = (kind: "enroll" | "unlock") => async (c: Context) => {
    if (c.req.header("X-Panel-Write") !== "1") return c.text("Missing X-Panel-Write header", 400);
    const body = await c.req.json().catch(() => null);
    if (typeof body?.pin !== "string") return c.text("Bad pin", 400);
    const result =
      kind === "unlock"
        ? await deps.lock.unlockWithPin(body.pin)
        : await deps.lock.verifyPin(body.pin);
    if (!result.ok) {
      if ("busy" in result) return c.text("PIN check busy", 429);
      return c.text(
        result.configured ? "Wrong PIN" : "PIN not configured",
        result.configured ? 403 : 503,
      );
    }
    if (kind === "unlock") return c.json({ ok: true });
    const secure =
      new URL(c.req.url).protocol === "https:" ||
      (await panelSecret("PANEL_SECURE_COOKIE")) === "1";
    try {
      const token = await deps.trust.issue();
      return c.body(null, 204, { "Set-Cookie": trustCookie(token, secure) });
    } catch {
      return c.text("Browser enrollment unavailable", 503);
    }
  };
  app.post("/api/browser/enroll", pinWrite("enroll"));

  // Mac presence: renew (present:true) or say goodbye (present:false — the
  // Mac's screen locked). Deliberately NOT gated by the locked-403: this IS
  // an unlock channel; the long random device key is the whole gate.
  app.post("/api/presence", async (c) => {
    if (c.req.header("X-Panel-Write") !== "1") return c.text("Missing X-Panel-Write header", 400);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.key !== "string") return c.text("Bad body", 400);
    let report: Parameters<LockModule["setPresence"]>[1];
    if (
      body.kind === "handshake" &&
      body.present === undefined &&
      body.generation === undefined &&
      (body.reset === undefined || typeof body.reset === "boolean")
    ) {
      report = body.reset ? "reset" : "handshake";
    } else if (typeof body.present !== "boolean") {
      return c.text("Bad body", 400);
    } else if (body.kind === undefined && body.generation === undefined) {
      report = body.present;
    } else if (
      (body.kind === "snapshot" || body.kind === "edge") &&
      (body.generation === undefined || typeof body.generation === "string")
    ) {
      report = { present: body.present, kind: body.kind, generation: body.generation };
    } else {
      return c.text("Bad body", 400);
    }
    const result = await deps.lock.setPresence(body.key, report, () => deps.focus.leave());
    if (result.ok) return c.json({ ok: true, generation: deps.lock.presenceGeneration() });
    return c.text(
      result.reason === "wrong" ? "Wrong device key" : "Device key not configured",
      result.reason === "wrong" ? 403 : 503,
    );
  });

  const pageTabs = new Map<string, TabId>([
    ["/", "clock"],
    ["/clock", "clock"],
    ["/index.html", "clock"],
    ["/glm", "glm"],
    ["/today", "today"],
  ]);
  app.use("*", async (c, next) => {
    if (deps.trust.deadline(c.req.header("Cookie")) === null) {
      const page = pageTabs.has(c.req.path) || c.req.path === "/vikunja";
      if (page && (c.req.method === "GET" || c.req.method === "HEAD")) return c.html(browserGate);
      return c.text("Browser enrollment required", 401);
    }
    await next();
  });
  app.get("/api/browser/status", (c) => c.body(null, 204));

  // Register explicit write routes before the default method guard.
  // The header forces a CORS preflight for cross-site writers; none is allowed.
  const taskWrite = (kind: TaskAction["kind"]) => async (c: Context) => {
    if (deps.lock.isLocked()) return c.text("Panel is locked", 403);
    if (c.req.header("X-Panel-Write") !== "1") return c.text("Missing X-Panel-Write header", 400);
    let action: TaskAction;
    if (kind === "start" || kind === "done") {
      const id = c.req.param("id");
      if (!validTaskId(id)) return c.text("Bad task id", 400);
      action = { kind, id };
    } else if (kind === "snooze" || kind === "clear-time" || kind === "undo-done") {
      const id = c.req.param("id");
      if (!validTaskId(id)) return c.text("Bad task id", 400);
      const generation = unlockGeneration;
      const body = await c.req.json().catch(() => null);
      if (generation !== unlockGeneration || deps.lock.isLocked()) {
        return c.text("Panel is locked", 403);
      }
      if (kind === "undo-done") {
        const undoToken: unknown = body?.undoToken;
        if (typeof undoToken !== "string" || !undoToken || undoToken.length > 128)
          return c.text("Bad undo token", 400);
        action = { kind, id, undoToken };
      } else {
        const scheduledAt: unknown = body?.scheduledAt;
        if (!validScheduledAt(scheduledAt)) return c.text("Bad schedule timestamp", 400);
        action = { kind, id, scheduledAt };
      }
    } else if (kind === "review") {
      const body = await c.req.json().catch(() => null);
      const startedAt: unknown = body?.startedAt;
      const decision: unknown = body?.decision;
      if (typeof startedAt !== "number" || !Number.isSafeInteger(startedAt) || startedAt < 0) {
        return c.text("Bad review timestamp", 400);
      }
      if (decision !== undefined && decision !== "credit" && decision !== "ignore") {
        return c.text("Bad review decision", 400);
      }
      action = { kind, startedAt, decision };
    } else {
      action = { kind };
    }
    const result = await deps.focus.execute(action);
    if (typeof result !== "string") return c.json(result);
    if (result === "locked") return c.text("Panel is locked", 403);
    if (
      result === "busy" ||
      result === "credit-conflict" ||
      result === "schedule-conflict" ||
      result === "undo-conflict"
    ) {
      return c.json({ result }, 409);
    }
    if (result === "unavailable" || result === "uncertain") return c.json({ result }, 502);
    return c.json({ result });
  };
  app.post("/api/today/tasks/:id/done", taskWrite("done"));
  app.post("/api/today/tasks/:id/undo-done", taskWrite("undo-done"));
  app.post("/api/today/tasks/:id/start", taskWrite("start"));
  app.post("/api/today/tasks/:id/snooze", taskWrite("snooze"));
  app.post("/api/today/tasks/:id/clear-time", taskWrite("clear-time"));
  app.post("/api/today/pause", taskWrite("pause"));
  app.post("/api/today/review", taskWrite("review"));

  // Browser trust admits the request; these routes change the global lock.
  app.post("/api/lock", async (c) => {
    if (c.req.header("X-Panel-Write") !== "1") return c.text("Missing X-Panel-Write header", 400);
    await deps.lock.lockAll(() => deps.focus.leave());
    return c.json({ ok: true });
  });

  app.post("/api/unlock", pinWrite("unlock"));

  // Old server answered GET/HEAD only — except the POST routes above.
  app.use("*", async (c, next) => {
    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      return c.text("Method Not Allowed", 405);
    }
    await next();
  });

  // Direct requests (including no-JS links) get a full tab-specific bootstrap.
  // After hydration Vue Router navigates without another document request.
  const page = (tab: TabId) => async (c: Context) => {
    if (!deps.renderPage) return c.text("web package not built — run `npm run build` first", 503);
    const locked = deps.lock.isLocked();
    // A locked panel only ever shows the clock: the data tabs redirect there,
    // so the lock holds at the URL level too, not just the rail's click guard.
    if (locked && tab !== "clock") return c.redirect("/");
    const state = await stateFor(deps.hub, tab, deps.build, () => deps.lock.isLocked());
    // A lease can expire during the desktop round trip.
    const nowLocked = deps.lock.isLocked();
    if (nowLocked && tab !== "clock") return c.redirect("/");
    if (nowLocked) state.focus = IDLE_FOCUS;
    const html = await deps.renderPage(tab, state, nowLocked, deps.lock.pinConfigured());
    // Discard an unlocked render if the lease expired while Vue was rendering.
    if (!nowLocked && deps.lock.isLocked()) return c.redirect("/");
    return c.html(html);
  };
  for (const [path, tab] of pageTabs) app.get(path, page(tab));
  app.get("/vikunja", (c) => c.redirect(deps.lock.isLocked() ? "/" : "/today"));

  // Debug view: every source's cached state + the client viewport. The old
  // /api/state poll is gone with the poll itself — the panel's steady-state
  // transport is the /ws socket (ws.ts).
  app.get("/api/raw", (c) => {
    const {
      today: _today,
      "today-stats": _stats,
      tracker: _tracker,
      focus: _focus,
      ...sources
    } = deps.hub.dump();
    return c.json({ sources, client: deps.clientInfo() });
  });

  // Static fallback, registered last so /index.html is never served raw.
  app.get("*", async (c) => {
    const result: StaticResult | null = await serveStatic(deps.staticRoots, c.req.path);
    if (!result) return c.text("Not Found", 404);
    if (result.status !== 200) return c.text(String(result.body), 400);
    return c.body(toArrayBuffer(result.body), 200, { "Content-Type": result.type });
  });

  app.onError((err, c) => {
    process.stderr.write(
      `[mira-panel] ${c.req.method} ${c.req.path} failed: ${(err as Error).stack ?? String(err)}\n`,
    );
    return c.text("Internal Server Error", 500);
  });

  return app;
}
