// Derives the client-facing PanelState from the hub. This is the single
// contract point between server and web: SSR renders it, the page embeds it
// as JSON for hydration, and the WS topics push the very same payload
// shapes — slices go through payloadFor() on both paths, which is what
// keeps the SSR pass and the update patches display-identical.
//
// Bootstrap is tab-aware since the subscription refactor: a page embeds
// exactly the slices its tab declares (TOPICS_FOR_TAB), so the clock page
// no longer waits for (or carries) the Today rows, the DeepSeek
// balance or the Tavily credits.

import type { CodexState, GlmState, PanelState, TabId } from "@mira-panel/shared";

import { payloadFor, type AnySourceState, type Hub, type SourceName } from "./hub.ts";

/** The never-fetched stub slices embed for topics the tab does not declare
 *  (deepseek/tavily off the GLM tab). Nothing renders them there; the shape
 *  only has to satisfy PanelState. */
const NEVER: AnySourceState = {
  ok: false,
  stale: false,
  error: null,
  fetchedAt: "—",
  fetchedDate: "",
  payload: null,
};

function glmSlice(tab: TabId, quota: AnySourceState, usage: AnySourceState): GlmState {
  const { usage: today, ...usageHealth } = payloadFor("glm:usage", usage);
  if (tab !== "glm") {
    // Rail-only: the quota walk happened, the usage endpoints never ran.
    const rail = payloadFor("glm:rail", quota);
    return { ...rail, weekly: null, mcp: null, usage: null, usageHealth };
  }
  const pools = payloadFor("glm:quota", quota);
  return { ...pools, usage: today, usageHealth };
}

function codexSlice(tab: TabId, c: AnySourceState): CodexState {
  if (tab !== "glm") {
    // Rail-only: the weekly window; the card-only fields stay null off-tab.
    const rail = payloadFor("codex:rail", c);
    return {
      ...rail,
      planType: null,
      primary: null,
      creditsBalance: null,
      resetCredits: null,
    } as CodexState;
  }
  return payloadFor("codex:full", c) as CodexState;
}

/** Assemble a tab's bootstrap: the sources its topics need are read through
 *  the hub (fresh within the interval, fetched otherwise — deduped with any
 *  in-flight round); the rest embeds the last-known state when there is
 *  one. `now` is stamped after the reads so countdowns are pure functions
 *  of (resetMs, now) — hydration-exact by construction. */
export async function stateFor(
  hub: Hub,
  tab: TabId,
  build: string,
  isLocked: () => boolean,
): Promise<PanelState> {
  const reads: Partial<Record<SourceName, Promise<AnySourceState>>> = {
    "glm-quota": hub.get("glm-quota"),
    codex: hub.get("codex"), // every tab's rail carries the OpenAI weekly readout
    today: hub.get("today"),
    focus: hub.get("focus"),
  };
  if (tab === "today") {
    reads.tracker = hub.get("tracker");
    if (!isLocked()) reads["today-stats"] = hub.get("today-stats");
  }
  if (tab === "glm") {
    reads["glm-usage"] = hub.get("glm-usage");
    reads.deepseek = hub.get("deepseek");
    reads.tavily = hub.get("tavily");
  }
  const s: Partial<Record<SourceName, AnySourceState>> = {};
  await Promise.all(
    (Object.keys(reads) as SourceName[]).map(async (k) => {
      s[k] = await reads[k]!;
    }),
  );

  return {
    build,
    now: Date.now(),
    glm: glmSlice(tab, s["glm-quota"]!, s["glm-usage"] ?? NEVER),
    codex: codexSlice(tab, s.codex!),
    today:
      tab === "today"
        ? payloadFor("today:full", s.today!)
        : { ...payloadFor("today:counts", s.today!), rows: null, plan: null },
    todayStats:
      s["today-stats"] && !isLocked() ? payloadFor("today:stats", s["today-stats"]) : null,
    tracker: payloadFor("today:tracker", s.tracker ?? NEVER),
    focus: payloadFor(tab === "today" ? "today:focus" : "today:focus-rail", s.focus!, isLocked()),
    deepseek: payloadFor(
      "deepseek",
      s.deepseek ?? hub.peek("deepseek") ?? NEVER,
    ) as PanelState["deepseek"],
    tavily: payloadFor("tavily", s.tavily ?? hub.peek("tavily") ?? NEVER) as PanelState["tavily"],
  };
}
