// WebSocket subscription contract between web and server.
//
// The data flow is pull-by-declaration: a page names the topics its tab
// actually renders, the hub fetches exactly the upstream sources behind
// those topics at each source's own cadence, and nothing else is fetched
// or sent. Topics are finer than sources on purpose — the clock tab's rail
// needs the small rail slices, not task details or model/tool usage. Both
// focus topics read the same local timer, with task details omitted off Today.

import type {
  CodexState,
  CodexWindow,
  DeepSeekState,
  Health,
  McpQuota,
  QuotaPool,
  TabId,
  TavilyState,
  UsageSummary,
  TodayState,
  TodayStatsState,
  TrackerState,
  FocusState,
} from "./types.ts";

export type TopicId =
  | "glm:quota" // 5-hour + weekly + MCP pools (one upstream quota call)
  | "glm:rail" // 5-hour pool only — the rail preview on other tabs
  | "glm:usage" // today's model/tool usage (GLM tab only)
  | "codex:full" // subscription rate-limit windows (LLM tab card)
  | "codex:rail" // weekly window only — the rail preview on other tabs
  | "today:full" // plan and hand-ordered rows
  | "today:counts" // count only — the rail preview on other tabs
  | "today:stats" // workday aggregates, never raw history
  | "today:tracker"
  | "today:focus" // full focus state, including the review's task title
  | "today:focus-rail" // timer and review interval, no task title
  | "deepseek" // balance card (GLM tab)
  | "tavily"; // credits card (GLM tab)

/** Each subscribe replaces the connection's topics with the selected tab's set. */
export const TOPICS_FOR_TAB: Record<TabId, readonly TopicId[]> = {
  clock: ["glm:rail", "codex:rail", "today:counts", "today:focus-rail"],
  glm: [
    "glm:quota",
    "glm:usage",
    "codex:full",
    "today:counts",
    "today:focus-rail",
    "deepseek",
    "tavily",
  ],
  today: ["glm:rail", "codex:rail", "today:full", "today:stats", "today:tracker", "today:focus"],
};

// ------------------------------------------------------------ payloads
// Every payload carries its slice's own Health fields so each topic reports
// its freshness independently (the navbar stamp reads the active tab's).

export interface GlmRailPayload extends Health {
  fiveHour: QuotaPool | null;
}

export interface GlmQuotaPayload extends Health {
  fiveHour: QuotaPool | null;
  weekly: QuotaPool | null;
  mcp: McpQuota | null;
}

export interface GlmUsagePayload extends Health {
  usage: UsageSummary | null;
}

export interface CodexRailPayload extends Health {
  /** The weekly window only — the rail's second readout. */
  secondary: CodexWindow | null;
}

export interface TopicPayloadMap {
  "glm:quota": GlmQuotaPayload;
  "glm:rail": GlmRailPayload;
  "glm:usage": GlmUsagePayload;
  "codex:full": CodexState;
  "codex:rail": CodexRailPayload;
  "today:full": TodayState;
  "today:stats": TodayStatsState;
  "today:tracker": TrackerState;
  "today:focus": FocusState;
  "today:focus-rail": FocusState;
  "today:counts": Health & Pick<TodayState, "count">;
  deepseek: DeepSeekState;
  tavily: TavilyState;
}

// ------------------------------------------------------------ messages

export interface SubscribeMsg {
  type: "subscribe";
  /** Echoed in hello to identify the tab declaration it acknowledges. */
  subscriptionId?: number;
  tab: TabId;
  vw?: number;
  vh?: number;
  dpr?: number;
}

export interface RefreshMsg {
  type: "refresh";
  /** Echoed in ack, even if the connection changes tabs before the round finishes. */
  requestId?: number;
}

export type ClientMsg = SubscribeMsg | RefreshMsg;

export interface HelloMsg {
  type: "hello";
  subscriptionId?: number;
  /** Server build id — a mismatch is the deploy signal, same contract the
   *  old 60s poll carried. */
  build: string;
  now: number;
  /** Server-authoritative lock at hello time — a reconnecting page adopts
   *  it, so transitions that happened while it was offline self-correct. */
  locked: boolean;
}

export interface UpdateMsg<T extends TopicId = TopicId> {
  type: "update";
  topic: T;
  /** Server timestamp stamped right after the fetch resolved; countdowns
   *  advance with updates exactly the way they advanced with polls. */
  now: number;
  data: TopicPayloadMap[T];
}

/** The forced round behind a client "refresh" finished. */
export interface AckMsg {
  type: "ack";
  requestId?: number;
}

/** Edge-triggered lock transition, zero payload beyond the flag: unlock
 *  events never wait for data — pages render from cached snapshots and
 *  fresh numbers arrive as ordinary update messages. */
export interface LockedMsg {
  type: "locked";
  locked: boolean;
  now: number;
}

/** App-level keepalive: browsers answer WS ping frames without waking JS,
 *  so the server speaks JSON pings the page can actually see. */
export interface PingMsg {
  type: "ping";
}

export type ServerMsg = HelloMsg | UpdateMsg | AckMsg | LockedMsg | PingMsg;
