import { computed, shallowReactive, ref, type Ref } from "vue";
import {
  TOPICS_FOR_TAB,
  type FocusState,
  type Health,
  type PanelState,
  type TabId,
  type TopicId,
  type TopicPayloadMap,
  type UpdateMsg,
} from "@mira-panel/shared";

const NEVER: Health = { ok: false, stale: false, error: null, fetchedAt: "—" };
const health = ({ ok, stale, error, fetchedAt }: Health): Health => ({
  ok,
  stale,
  error,
  fetchedAt,
});
function railFocus(
  { phase, startedAt, endsAt, waitingSince, review }: FocusState,
  hideReview: boolean,
): FocusState {
  return {
    phase,
    startedAt,
    endsAt,
    waitingSince,
    ...(!hideReview &&
      review && {
        review: { startedAt: review.startedAt, endedAt: review.endedAt, status: review.status },
      }),
  };
}

/** The rail tracks the latest common fields, regardless of their projection.
 * Detail payloads are independent snapshots: a count, health stamp or focus
 * interval received on Clock is never a newer version of a Today detail. */
export function usePanelCache(
  initial: PanelState,
  tab: Readonly<Ref<TabId>>,
  locked: Ref<boolean>,
  hidden: Ref<boolean>,
) {
  const { build } = initial;
  const now = ref(initial.now);
  const rail = shallowReactive({
    glm: { ...health(initial.glm), fiveHour: initial.glm.fiveHour },
    codex: { ...health(initial.codex), secondary: initial.codex.secondary },
    today: { ...health(initial.today), count: initial.today.count },
    focus: railFocus(initial.focus, locked.value),
  });
  const exact = shallowReactive<Partial<TopicPayloadMap>>({});
  if (!locked.value) {
    // Only the declared SSR topics are snapshots; off-tab fields in the
    // bootstrap can be stubs (or old hub peeks), not evidence of a load.
    const ssr: Partial<TopicPayloadMap> = {
      "glm:rail": rail.glm,
      "glm:quota": { ...rail.glm, weekly: initial.glm.weekly, mcp: initial.glm.mcp },
      "glm:usage": { ...initial.glm.usageHealth, usage: initial.glm.usage },
      "codex:rail": rail.codex,
      "codex:full": initial.codex,
      "today:counts": rail.today,
      "today:full": initial.today,
      "today:stats": initial.todayStats ?? undefined,
      "today:tracker": initial.tracker,
      "today:focus": initial.focus,
      "today:focus-rail": rail.focus,
      deepseek: initial.deepseek,
      tavily: initial.tavily,
    };
    for (const topic of TOPICS_FOR_TAB[tab.value]) {
      if (ssr[topic] !== undefined) Object.assign(exact, { [topic]: ssr[topic] });
    }
  }

  function purge(): void {
    for (const topic of Object.keys(exact) as TopicId[]) delete exact[topic];
    rail.focus = railFocus(rail.focus, true);
  }

  function apply({ now: stamp, topic, data }: UpdateMsg): void {
    // Update the clock projections explicitly rather than copying a full
    // payload into a rail slot (the latter would defeat lock-time eviction).
    switch (topic) {
      case "glm:rail":
      case "glm:quota":
        rail.glm = {
          ...health(data as Health),
          fiveHour: (data as TopicPayloadMap["glm:rail"]).fiveHour,
        };
        break;
      case "codex:rail":
      case "codex:full":
        rail.codex = {
          ...health(data as Health),
          secondary: (data as TopicPayloadMap["codex:rail"]).secondary,
        };
        break;
      case "today:counts":
      case "today:full":
        rail.today = {
          ...health(data as Health),
          count: (data as TopicPayloadMap["today:counts"]).count,
        };
        break;
      case "today:focus":
      case "today:focus-rail":
        rail.focus = railFocus(data as FocusState, locked.value);
        break;
    }
    if (!locked.value) Object.assign(exact, { [topic]: data });
    now.value = stamp;
  }

  const hasTopic = (topic: TopicId): boolean =>
    !locked.value && !hidden.value && exact[topic] !== undefined;
  const state = computed<PanelState>(() => {
    const safe = locked.value || hidden.value;
    const glm = !safe && tab.value === "glm";
    const today = !safe && tab.value === "today";
    const quota = glm ? exact["glm:quota"] : undefined;
    const usage = glm ? exact["glm:usage"] : undefined;
    return {
      build,
      now: now.value,
      glm: {
        ...(quota ?? rail.glm),
        weekly: quota?.weekly ?? null,
        mcp: quota?.mcp ?? null,
        usage: usage?.usage ?? null,
        usageHealth: usage ? health(usage) : NEVER,
      },
      codex: (glm && exact["codex:full"]) || {
        ...rail.codex,
        primary: null,
        planType: null,
        creditsBalance: null,
        resetCredits: null,
      },
      today: (today && exact["today:full"]) || { ...rail.today, rows: null, plan: null },
      todayStats: (today && exact["today:stats"]) || null,
      tracker: (today && exact["today:tracker"]) || { ...NEVER, current: null },
      focus: (today && exact["today:focus"]) || (safe ? railFocus(rail.focus, true) : rail.focus),
      deepseek: (glm && exact.deepseek) || { ...NEVER, balance: null },
      tavily: (glm && exact.tavily) || { ...NEVER, usage: null },
    };
  });
  return { state, hasTopic, apply, purge };
}
