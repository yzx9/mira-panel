// The subscription hub: the panel's single scheduler and cache.
//
// Data flows by declaration — a page connects and names the topics its tab
// renders; the hub maps topics onto upstream fetch units ("sources"), keeps
// one ref-counted timer per source, and pushes each fetch result to the
// connections that declared a topic of that source, projected down to the
// slice that topic actually carries (the rail topics send a few dozen bytes,
// not the full state). A source with zero subscribers has no timer, so an
// unwatched panel makes zero upstream calls — this is where the old 60s
// whole-panel poll's waste went away.
//
// The hub also owns the health contract the data layers used to carry
// themselves: in-flight dedup, keep-last-good-numbers-on-error with the
// stale flag, and the fetchedAt/fetchedDate stamps. The layers themselves
// are now pure fetches that throw.

import {
  fmtDate,
  fmtTime,
  PING_MS,
  TOPICS_FOR_TAB,
  type ClientMsg,
  type Health,
  type FocusState,
  type CurrentTask,
  type QuotaPool,
  type ServerMsg,
  type TabId,
  type TopicId,
  type TopicPayloadMap,
  type TodayStats,
} from "@mira-panel/shared";

import { fetchDeepSeekBalance } from "./data/deepseek.ts";
import { fetchCodexLimits, type CodexBody } from "./data/codex.ts";
import { fetchTavilyUsage } from "./data/tavily.ts";
import { fetchGlmQuota, fetchGlmUsage, type GlmQuotaBody, type UsageRaw } from "./data/usage.ts";
import {
  DispatchCancelled,
  TaskApiError,
  taskApi,
  type TaskApi,
  type TodayBody,
} from "./data/superProductivity.ts";
import { createFocus, IDLE_FOCUS, type ScheduleAction } from "./focus.ts";
import { openFocusStore } from "./focusStore.ts";
import type { LockView } from "./lock.ts";
import { noteClientViewportValues } from "./viewport.ts";

/** Upstream fetch unit. Several topics can share one source (glm:quota and
 *  glm:rail read the same quota endpoint; only the projection differs). */
export type SourceName =
  | "glm-quota"
  | "glm-usage"
  | "codex"
  | "today"
  | "today-stats"
  | "tracker"
  | "focus"
  | "deepseek"
  | "tavily";

export interface SourceDef<T> {
  /** Refresh cadence while the panel is unlocked. */
  intervalMs: number;
  /** Cadence while the panel is locked (e-paper and upstreams quiet). */
  lockedIntervalMs: number;
  /** Upstream's own repeat-query floor: EVERY read path serves cache within
   *  max(intervalMs, floorMs) — periodic ticks, client refreshes, unlock
   *  bursts and SSR alike — so lock/unlock cycling can never hammer an
   *  API that allows one query per window (DeepSeek: 5 minutes). Only the
   *  write route's forceRefresh bypasses it, to see its own write.
   *  Defaults to intervalMs. */
  floorMs?: number;
  /** Pure upstream read; throws on failure. */
  fetch: () => Promise<T>;
  /** Body to serve when no fetch ever succeeded (all-null slice). */
  empty: () => T;
}

/** A source's cached state: the body plus the Health fields the hub stamps. */
export interface SourceState<T> extends Health {
  fetchedDate: string;
  payload: T;
}

export type AnySourceState = SourceState<unknown>;

const TOPIC_SOURCE: Record<TopicId, SourceName> = {
  "glm:quota": "glm-quota",
  "glm:rail": "glm-quota",
  "glm:usage": "glm-usage",
  "codex:full": "codex",
  "codex:rail": "codex",
  "today:full": "today",
  "today:counts": "today",
  "today:stats": "today-stats",
  "today:tracker": "tracker",
  "today:focus": "focus",
  "today:focus-rail": "focus",
  deepseek: "deepseek",
  tavily: "tavily",
};

function sourcesOf(topics: Iterable<TopicId>): Set<SourceName> {
  return new Set([...topics].map((t) => TOPIC_SOURCE[t]));
}

/** Project a source state down to the payload a topic carries — the wire
 *  contract's single authority, used by the periodic push, the
 *  subscribe-time snapshot AND the SSR bootstrap (state.ts), which is what
 *  keeps SSR output and update patches display-identical. Field-exact on
 *  purpose: raw-only fields (level, api, the hourly series, dueMs) never
 *  reach a payload. */
function projectImpl(topic: TopicId, s: AnySourceState, locked: boolean): TopicPayloadMap[TopicId] {
  const health = { ok: s.ok, stale: s.stale, error: s.error, fetchedAt: s.fetchedAt };
  // Bodies can legitimately be null (glm-usage's never-fetched shape); the
  // per-case casts must tolerate that instead of crashing the broadcast.
  const q = (s.payload ?? {}) as Partial<GlmQuotaBody>;
  const pool = (p: { pct: number; resetMs: number | null } | null | undefined): QuotaPool | null =>
    p ? { pct: p.pct, resetMs: p.resetMs } : null;
  switch (topic) {
    case "glm:rail":
      return { ...health, fiveHour: pool(q.fiveHour) };
    case "glm:quota":
      return {
        ...health,
        fiveHour: pool(q.fiveHour),
        weekly: pool(q.weekly),
        mcp: q.mcp
          ? {
              used: q.mcp.used,
              total: q.mcp.total,
              remain: q.mcp.remain,
              pct: q.mcp.pct,
              resetMs: q.mcp.resetMs,
              details: q.mcp.details.map((x) => ({ name: x.name, usage: x.usage })),
            }
          : null,
      };
    case "glm:usage": {
      const u = s.payload as UsageRaw | null; // null = never fetched
      return {
        ...health,
        usage: u ? { calls: u.calls, tokens: u.tokens, models: u.models, tools: u.tools } : null,
      };
    }
    case "codex:rail": {
      const c = (s.payload ?? {}) as Partial<CodexBody>;
      return { ...health, secondary: c.secondary ?? null };
    }
    case "codex:full": {
      const c = (s.payload ?? {}) as Partial<CodexBody>;
      // api (the raw dump copy) stays off the wire, like every raw-only field.
      return {
        ...health,
        planType: c.planType ?? null,
        primary: c.primary ?? null,
        secondary: c.secondary ?? null,
        creditsBalance: c.creditsBalance ?? null,
        resetCredits: c.resetCredits ?? null,
      };
    }
    case "today:counts":
      return { ...health, count: (s.payload as TodayBody | null)?.count ?? null };
    case "today:full": {
      const body = s.payload as TodayBody | null;
      return {
        ...health,
        count: body?.count ?? null,
        rows: body?.rows ?? null,
        plan: body?.plan ?? null,
      };
    }
    case "today:stats":
      return { ...health, stats: locked ? null : (s.payload as TodayStats | null) };
    case "today:tracker":
      return { ...health, current: (s.payload as CurrentTask | null) ?? null };
    case "today:focus":
    case "today:focus-rail": {
      const { phase, startedAt, endsAt, waitingSince, review } =
        (s.payload as FocusState | null) ?? IDLE_FOCUS;
      return {
        phase,
        startedAt,
        endsAt,
        ...(waitingSince !== undefined && { waitingSince }),
        ...(!locked &&
          review && {
            review: {
              startedAt: review.startedAt,
              endedAt: review.endedAt,
              status: review.status,
              ...(topic === "today:focus" && review.taskTitle
                ? { taskTitle: review.taskTitle }
                : {}),
              ...(topic === "today:focus" && review.canCredit ? { canCredit: true } : {}),
            },
          }),
      };
    }
    case "deepseek": {
      const d = (s.payload ?? {}) as { balance?: unknown };
      return { ...health, balance: d.balance ?? null } as TopicPayloadMap[TopicId];
    }
    case "tavily": {
      const t = (s.payload ?? {}) as { usage?: unknown };
      return { ...health, usage: t.usage ?? null } as TopicPayloadMap[TopicId];
    }
  }
}

/** Typed projection entry for call sites that know their topic. */
export function payloadFor<T extends TopicId>(
  topic: T,
  s: AnySourceState,
  locked = false,
): TopicPayloadMap[T] {
  return projectImpl(topic, s, locked) as TopicPayloadMap[T];
}

type ScheduleChange = Awaited<ReturnType<TaskApi["updateSchedule"]>>;

export interface Hub {
  /** Publish a verified schedule write without advancing the polling cadence. */
  applySchedule(
    action: ScheduleAction,
    todayStr: string,
    change: Exclude<ScheduleChange, "conflict">,
  ): void;
  /** SSR read: cached state when fresher than the interval, else a fetch
   *  (deduped with anything in flight). Never rejects. */
  get(source: SourceName): Promise<AnySourceState>;
  /** Last cached state without fetching, whatever its age. */
  peek(source: SourceName): AnySourceState | null;
  /** Clear the cache, then fetch now — the write route's completion answer.
   *  Subscribers receive the same push. */
  forceRefresh(source: SourceName): Promise<AnySourceState>;
  /** Every source's cached state, for /api/raw. */
  dump(): Record<string, AnySourceState>;
  /** Register a connection; returns its message/close handles. */
  attach(send: (msg: ServerMsg) => void): { message: (raw: string) => void; close: () => void };
}

export function createHub(
  build: string,
  defs: Record<SourceName, SourceDef<unknown>>,
  lockView?: LockView,
): Hub {
  interface Run {
    name: SourceName;
    def: SourceDef<unknown>;
    subs: Set<Conn>;
    timer: ReturnType<typeof setTimeout> | undefined;
    inflight: Promise<AnySourceState> | undefined;
    last: AnySourceState | undefined;
    /** A confirmed schedule write supersedes any Today poll already in flight. */
    revision: number;
    /** When the cache was last (re)filled — success or error-with-previous;
     *  hard failures with nothing ever served leave it 0 so reads retry. */
    at: number;
  }

  interface Conn {
    send: (msg: ServerMsg) => void;
    topics: Set<TopicId>;
    ping: ReturnType<typeof setInterval> | undefined;
  }

  const lock: LockView = lockView ?? { isLocked: () => false, onChange: () => () => undefined };

  const runs = {} as Record<SourceName, Run>;
  for (const name of Object.keys(defs) as SourceName[])
    runs[name] = {
      name,
      def: defs[name],
      subs: new Set(),
      timer: undefined,
      inflight: undefined,
      last: undefined,
      revision: 0,
      at: 0,
    };

  const conns = new Set<Conn>();

  /** A source's no-touch window: the stricter of the cadence and the
   *  upstream's own floor (see SourceDef.floorMs). */
  function floorOf(run: Run): number {
    return Math.max(run.def.intervalMs, run.def.floorMs ?? run.def.intervalMs);
  }

  // Lock transitions are edge-broadcast to every connection (pages repaint
  // the navbar, the companion notifies) and re-arm every timer — the global
  // lock flips the whole panel's cadence at once.
  lock.onChange((lockedNow) => {
    const now = Date.now();
    for (const conn of conns) conn.send({ type: "locked", locked: lockedNow, now });
    const focus = runs.focus;
    // Replay cached focus immediately, then reconcile active tracking after
    // unlock even if the local focus cache is still within its floor.
    if (!lockedNow && focus.subs.size) {
      if (focus.last) broadcastState("focus", focus.last);
      void tick(focus);
    }
    const stats = runs["today-stats"];
    if (!lockedNow && stats.subs.size) {
      if (stats.last) broadcastState("today-stats", stats.last);
      void readWithinFloor(stats);
    }
    for (const name of Object.keys(runs) as SourceName[]) arm(runs[name]);
  });

  // ------------------------------------------------------------- fetching

  function sendTopic(conn: Conn, topic: TopicId, state: AnySourceState, now: number): void {
    const locked = lock.isLocked();
    if (locked && !TOPICS_FOR_TAB.clock.includes(topic)) return;
    conn.send({ type: "update", topic, now, data: payloadFor(topic, state, locked) });
  }

  /** Push a resolved state to every subscriber of the source — including
   *  error states from a first-ever failure: a source that never succeeded
   *  must flag itself stale on the wire, not stay silent (the panel would
   *  show "—" forever with no health warning). */
  function broadcastState(source: SourceName, state: AnySourceState): void {
    const now = Date.now();
    for (const conn of runs[source].subs) {
      for (const topic of conn.topics) {
        if (TOPIC_SOURCE[topic] === source) sendTopic(conn, topic, state, now);
      }
    }
  }

  function carryTodayReminders(body: TodayBody, previous: TodayBody | null): TodayBody {
    if (!Array.isArray(body?.rows)) return body;
    const tracker = runs.tracker.last;
    const current = tracker?.ok ? (tracker.payload as CurrentTask | null) : null;
    const byId = new Map(
      previous?.rows?.filter((row) => row.reminderSuppressed).map((row) => [row.id, row]),
    );
    let changed = false;
    const rows = body.rows.map((row) => {
      if (row.scheduledAt === null) return row;
      const remembered = byId.get(row.id);
      const suppression =
        row.id === current?.id || row.id === current?.parentId
          ? "started"
          : remembered?.scheduledAt === row.scheduledAt
            ? remembered.reminderSuppressed
            : row.reminderSuppressed;
      if (suppression === row.reminderSuppressed) return row;
      changed = true;
      return { ...row, reminderSuppressed: suppression };
    });
    return changed ? { ...body, rows } : body;
  }

  function consumeStartedReminder(): void {
    const run = runs.today;
    const last = run.last;
    if (!last) return;
    const body = last.payload as TodayBody;
    const payload = carryTodayReminders(body, null);
    if (payload === body) return;
    run.last = { ...last, payload };
    broadcastState("today", run.last);
  }

  function mayRead(run: Run): boolean {
    return run.name !== "today-stats" || !lock.isLocked();
  }

  function readWithinFloor(run: Run): Promise<AnySourceState> {
    if (mayRead(run) && run.last && Date.now() - run.at < floorOf(run)) {
      return Promise.resolve(run.last);
    }
    return tick(run);
  }

  function tick(run: Run): Promise<AnySourceState> {
    if (!mayRead(run)) {
      return Promise.resolve({
        ok: false,
        stale: false,
        error: null,
        fetchedAt: "—",
        fetchedDate: "",
        payload: run.def.empty(),
      });
    }
    if (run.inflight) return run.inflight;
    const revision = run.revision;
    run.inflight = (async (): Promise<AnySourceState> => {
      try {
        const payload = await run.def.fetch();
        if (revision !== run.revision) {
          run.at = Date.now();
          return run.last!;
        }
        const state: AnySourceState = {
          ok: true,
          stale: false,
          error: null,
          fetchedAt: fmtTime(new Date()),
          fetchedDate: fmtDate(new Date()),
          payload:
            run.name === "today"
              ? carryTodayReminders(
                  payload as TodayBody,
                  (run.last?.payload ?? null) as TodayBody | null,
                )
              : payload,
        };
        run.last = state;
        run.at = Date.now();
        return state;
      } catch (err) {
        if (revision !== run.revision) {
          run.at = Date.now();
          return run.last!;
        }
        // Never hand the panel an empty screen: keep serving the last good
        // numbers and mark them stale so the kiosk shows a visible warning.
        const previous = run.last;
        const state: AnySourceState = {
          ok: false,
          stale: true,
          error: err instanceof Error ? err.message : String(err),
          fetchedAt: previous?.fetchedAt ?? "—",
          fetchedDate: previous?.fetchedDate ?? "",
          payload: previous?.payload ?? run.def.empty(),
        };
        // Keep first-failure states for the SP sources behind their cadence.
        if (
          previous ||
          run.name === "today" ||
          run.name === "today-stats" ||
          run.name === "tracker"
        ) {
          run.last = state;
          run.at = Date.now();
        }
        return state;
      } finally {
        run.inflight = undefined;
      }
    })();
    void run.inflight.then(
      (state) => {
        if (revision !== run.revision || (run.name === "today" && state !== run.last)) return;
        if (run.name === "tracker" && state.ok) consumeStartedReminder();
        broadcastState(run.name, state);
      },
      () => undefined, // tick never rejects; belt-and-braces for broadcast
    );
    return run.inflight;
  }

  // -------------------------------------------------------------- timers

  /** The panel is a single global lock: every connection runs at the locked
   *  cadence or none does. The upstream floor caps the timer too, so a
   *  future interval shorter than an API's repeat-query window still
   *  cannot tick through it. */
  function effectiveInterval(run: Run): number {
    const cadence = lock.isLocked() ? run.def.lockedIntervalMs : run.def.intervalMs;
    return Math.max(cadence, floorOf(run));
  }

  function arm(run: Run): void {
    clearTimeout(run.timer);
    run.timer = undefined;
    if (run.subs.size === 0 || !mayRead(run)) return;
    // A refresh or resubscribe can fill the cache just before this deadline.
    // Respect its floor, then anchor the next tick to the actual cache fill.
    const interval = effectiveInterval(run);
    const delay = run.last ? Math.max(0, run.at + interval - Date.now()) : interval;
    const timer = setTimeout(async () => {
      await readWithinFloor(run);
      if (run.timer === timer) arm(run); // still scheduled in the same lock gear
    }, delay);
    run.timer = timer;
  }

  function setTopics(conn: Conn, topics: readonly TopicId[]): void {
    const before = sourcesOf(conn.topics);
    conn.topics = new Set(topics);
    const after = sourcesOf(conn.topics);
    // Only demand crossing zero changes a timer's lifecycle. A new projection
    // or another subscriber to the same source keeps its existing deadline.
    for (const s of after) {
      if (before.has(s)) continue;
      const run = runs[s];
      run.subs.add(conn);
      if (run.subs.size === 1) arm(run);
    }
    for (const s of before) {
      if (after.has(s)) continue;
      const run = runs[s];
      run.subs.delete(conn);
      if (!run.subs.size) arm(run);
    }
  }

  function detach(conn: Conn): void {
    if (!conns.delete(conn)) return;
    clearInterval(conn.ping);
    setTopics(conn, []);
  }

  // ---------------------------------------------------------- connections

  return {
    applySchedule(action, todayStr, change) {
      const run = runs.today;
      const last = run.last;
      const body = last?.payload as TodayBody | undefined;
      if (!last || !body?.rows || body.todayStr !== todayStr) return;
      const row = body.rows.find((row) => row.id === action.id);
      // A concurrent post-write read may already have this occurrence, or a
      // newer desktop edit. Add its mute if it matches; never undo a newer edit.
      if (
        !row ||
        (row.scheduledAt !== action.scheduledAt && row.scheduledAt !== change.scheduledAt)
      ) {
        return;
      }
      const payload = carryTodayReminders(
        {
          ...body,
          rows: body.rows.map((candidate) =>
            candidate === row
              ? {
                  ...row,
                  ...change,
                  reminderSuppressed: change.scheduledAt === null ? undefined : "until-due",
                }
              : candidate,
          ),
        },
        null,
      );
      run.revision++;
      run.last = { ...last, payload };
      broadcastState("today", run.last);
    },
    get(source) {
      return readWithinFloor(runs[source]);
    },
    peek(source) {
      return runs[source].last ?? null;
    },
    async forceRefresh(source) {
      const run = runs[source];
      // Drain any fetch that started before the write landed: handing the
      // in-flight promise back would answer with the change not yet visible.
      if (run.inflight) await run.inflight.catch(() => undefined);
      // A failed post-write readback keeps last-good data, visibly stale.
      return tick(run);
    },
    dump() {
      const out: Record<string, AnySourceState> = {};
      for (const name of Object.keys(runs) as SourceName[])
        if (runs[name].last) out[name] = runs[name].last;
      return out;
    },
    attach(send) {
      const conn: Conn = { send, topics: new Set(), ping: undefined };
      conns.add(conn);
      // App-level keepalive: browser WS ping frames never wake JS, so the
      // client's watchdog can only see JSON pings. Never carries `now` —
      // countdown text must not advance on keepalives (e-paper quietness in
      // locked mode depends on updates being the only state changers).
      conn.ping = setInterval(() => send({ type: "ping" }), PING_MS);

      return {
        message(raw) {
          let msg: ClientMsg;
          try {
            msg = JSON.parse(raw) as ClientMsg;
          } catch {
            return; // a malformed frame never kills the connection
          }
          switch (msg?.type) {
            case "subscribe": {
              noteClientViewportValues(msg.vw, msg.vh, msg.dpr);
              setTopics(conn, TOPICS_FOR_TAB[msg.tab as TabId] ?? []);
              send({
                type: "hello",
                build,
                now: Date.now(),
                locked: lock.isLocked(),
                ...(Number.isFinite(msg.subscriptionId) && { subscriptionId: msg.subscriptionId }),
              });
              // Snapshot whatever is cached right now (even stale — the
              // display contract is keep-serving), then let the timer (or a
              // first-ever fetch kicked below) deliver the fresh round.
              for (const topic of conn.topics) {
                const run = runs[TOPIC_SOURCE[topic]];
                if (run.last) sendTopic(conn, topic, run.last, Date.now());
              }
              for (const source of sourcesOf(conn.topics)) void readWithinFloor(runs[source]);
              break;
            }
            case "refresh": {
              const { requestId } = msg;
              const sources = sourcesOf(conn.topics);
              // Capture the request and its sources before a later subscribe
              // can replace the topics while these floor-gated reads finish.
              void Promise.all([...sources].map((s) => readWithinFloor(runs[s]))).then(() => {
                if (conns.has(conn)) {
                  send({ type: "ack", ...(Number.isFinite(requestId) && { requestId }) });
                }
              });
              break;
            }
            // No default: unknown messages are ignored, not fatal.
          }
        },
        close() {
          detach(conn);
        },
      };
    },
  };
}

// ----------------------------------------------------------- production hub

const MIN = 60_000;

/** Production cadences (see README's 数据流 section):
 *   glm-quota / glm-usage / today — 60s, 10min while locked
 *   deepseek / tavily — 30min (a balance and a monthly credit pool are slow);
 *   deepseek also carries a 5min upstream floor — the API allows one query
 *   per 5 minutes, so no burst path may re-ask it sooner
 *   codex — 5min / 15min locked: the rate-limit windows roll slowly and each
 *   fetch spawns one stdio app-server round; the 1min floor keeps refresh
 *   bursts from respawning the CLI process back-to-back */
export async function createPanelServices(
  build: string,
  lockView: LockView,
  { api = taskApi, focusFile }: { api?: TaskApi; focusFile?: string } = {},
) {
  async function pollCurrent() {
    const previous = hub.peek("tracker");
    const sample = await hub.get("tracker");
    // An empty sample from before the deadline cannot confirm an automatic break.
    if (!sample.ok || sample.stale || (sample === previous && sample.payload === null))
      return undefined;
    return payloadFor("today:tracker", sample).current;
  }
  const focus = createFocus({
    pollCurrent,
    store: await openFocusStore(focusFile),
    api,
    lastCurrent: () => (hub.peek("tracker")?.payload as CurrentTask | null) ?? null,
    async readCurrent() {
      const tracker = payloadFor("today:tracker", await hub.forceRefresh("tracker"));
      if (!tracker.ok) throw new Error("SP tracker unavailable");
      return tracker.current;
    },
    async refreshList(id, expectPresent) {
      const list = payloadFor("today:full", await hub.forceRefresh("today"));
      const confirmed = list.ok && list.rows?.some((row) => row.id === id) === expectPresent;
      // An undo can change the day's count even if the task left Today.
      if (confirmed || expectPresent) void hub.forceRefresh("today-stats");
      return confirmed;
    },
    async refreshEffort() {
      await hub.forceRefresh("today");
    },
    async canSelect(id) {
      const list = payloadFor("today:full", await hub.get("today"));
      return list.ok && list.rows?.some((row) => row.id === id) === true;
    },
    async updateSchedule(action, target, mayDispatch) {
      const list = await hub.get("today");
      if (!mayDispatch()) return "locked";
      const body = list.payload as TodayBody | null;
      if (!list.ok || !body?.todayStr) return "unavailable";
      if (body.rows?.find((row) => row.id === action.id)?.scheduledAt !== action.scheduledAt) {
        return "schedule-conflict";
      }
      try {
        const change = await api.updateSchedule(
          action.id,
          action.scheduledAt,
          body.todayStr,
          target,
          mayDispatch,
        );
        if (change === "conflict") return "schedule-conflict";
        hub.applySchedule(action, body.todayStr, change);
        return "ok";
      } catch (err) {
        if (err instanceof DispatchCancelled) return "locked";
        return err instanceof TaskApiError && !err.uncertain ? "unavailable" : "uncertain";
      }
    },
    locked: () => lockView.isLocked(),
    publish: () => {
      void hub.forceRefresh("focus");
    },
  });
  const hub: Hub = createHub(
    build,
    {
      "glm-quota": {
        intervalMs: MIN,
        lockedIntervalMs: 10 * MIN,
        fetch: fetchGlmQuota,
        empty: () => ({ level: "", fiveHour: null, weekly: null, mcp: null }),
      },
      "glm-usage": {
        intervalMs: MIN,
        lockedIntervalMs: 10 * MIN,
        // null body = never fetched: the usage card hides, never zeroes.
        fetch: fetchGlmUsage,
        empty: () => null,
      },
      codex: {
        intervalMs: 5 * MIN,
        lockedIntervalMs: 15 * MIN,
        floorMs: MIN,
        fetch: fetchCodexLimits,
        empty: () => ({
          planType: null,
          primary: null,
          secondary: null,
          creditsBalance: null,
          resetCredits: null,
          api: null,
        }),
      },
      today: {
        intervalMs: MIN,
        lockedIntervalMs: 10 * MIN,
        fetch: api.list,
        empty: () => ({ count: null, rows: null, plan: null }),
      },
      "today-stats": {
        intervalMs: MIN,
        lockedIntervalMs: 10 * MIN,
        fetch: () => api.stats(() => !lockView.isLocked()),
        empty: () => null,
      },
      tracker: {
        intervalMs: 15_000,
        lockedIntervalMs: 10 * MIN,
        async fetch() {
          // Share the read with focus so a desktop start or stop is noticed between focus ticks.
          const current = api.current();
          await focus.observeTracker(() => current, { publish: true });
          return current;
        },
        empty: () => null,
      },
      focus: {
        intervalMs: MIN,
        lockedIntervalMs: 10 * MIN,
        async fetch() {
          // Also runs for the unlocked rail; the tracker poll is still
          // floor-gated, and task details never reach the rail projection.
          await focus.observeTracker(pollCurrent);
          return focus.snapshot();
        },
        empty: () => IDLE_FOCUS,
      },
      deepseek: {
        intervalMs: 30 * MIN,
        lockedIntervalMs: 30 * MIN,
        floorMs: 5 * MIN,
        fetch: fetchDeepSeekBalance,
        empty: () => ({ balance: null, api: null }),
      },
      tavily: {
        intervalMs: 30 * MIN,
        lockedIntervalMs: 30 * MIN,
        fetch: fetchTavilyUsage,
        empty: () => ({ usage: null, api: null }),
      },
    },
    lockView,
  );
  return { hub, focus };
}
