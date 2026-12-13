import { computed, inject, onScopeDispose, provide, ref, watch, type InjectionKey } from "vue";
import { useRouter } from "vue-router";
import { tabTitle, type PanelState, type TabId } from "@mira-panel/shared";
import type { UsageDetailKind } from "./components/glm/usageDetails";
import { useClock } from "./composables/useClock";
import { useLock } from "./composables/useLock";
import { usePanelState } from "./composables/usePanelState";
import { useTodayActions } from "./composables/useTodayActions";

export interface Bootstrap {
  tab: TabId;
  state: PanelState;
  locked: boolean;
  pinConfigured: boolean;
}

// Handed to the root as a provider, not a root prop: Vapor calls a
// function-valued raw prop as a reactive source while collecting props.
export const takeBootstrapKey: InjectionKey<() => Bootstrap> = Symbol("takeBootstrap");

function createPanelStore({ state: initial, locked: initialLock, pinConfigured }: Bootstrap) {
  const router = useRouter();
  const lockState = useLock(initialLock);
  const { locked } = lockState;
  const tab = computed<TabId>(() =>
    locked.value ? "clock" : (router.currentRoute.value.name as TabId),
  );
  const transport = usePanelState(initial, tab, locked);
  const { state, currentTopic } = transport;
  const { clockNow } = useClock(initial.now);
  const displayNow = computed(() => Math.max(clockNow.value, state.value.now));
  const actions = useTodayActions(
    () =>
      locked.value ||
      tab.value !== "today" ||
      transport.connectionNotice.value !== null ||
      !currentTopic("today:full") ||
      !currentTopic("today:tracker") ||
      !currentTopic("today:focus"),
  );
  const usageDetail = ref<UsageDetailKind | null>(null);
  const removeGuard = router.beforeEach((to) =>
    locked.value && to.name !== "clock" ? { name: "clock", replace: true } : true,
  );
  onScopeDispose(removeGuard);

  watch(
    tab,
    () => {
      usageDetail.value = null;
      actions.leavePage();
    },
    { flush: "sync" },
  );
  watch(locked, async (value) => {
    if (value) {
      lockState.rememberTab();
      if (router.currentRoute.value.name !== "clock") await router.replace({ name: "clock" });
    } else {
      const back = lockState.consumeTab();
      if (back) await router.replace(back);
      if (!locked.value) transport.refresh(true);
    }
  });
  watch(tab, (value) => {
    if (typeof document !== "undefined") document.title = tabTitle(value);
  });
  return { tab, ...lockState, ...transport, ...actions, displayNow, pinConfigured, usageDetail };
}

const panelKey: InjectionKey<ReturnType<typeof createPanelStore>> = Symbol("panel");

/** The root owns the scope (and the only socket); changing views cannot dispose it. */
export function providePanel(bootstrap: Bootstrap) {
  const panel = createPanelStore(bootstrap);
  provide(panelKey, panel);
  return panel;
}

export function usePanel() {
  const panel = inject(panelKey);
  if (!panel) throw new Error("Panel store missing");
  return panel;
}
