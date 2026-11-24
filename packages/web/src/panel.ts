import { computed, inject, onScopeDispose, provide, ref, watch, type InjectionKey } from "vue";
import { useRouter } from "vue-router";
import { tabTitle, type TabId } from "@mira-panel/shared";
import type { Bootstrap } from "./app";
import type { UsageDetailKind } from "./components/glm/usageDetails";
import { kioskChild } from "./kiosk";
import { useClock } from "./composables/useClock";
import { useLock } from "./composables/useLock";
import { usePanelState } from "./composables/usePanelState";
import { useTodayActions } from "./composables/useTodayActions";

function createPanelStore({ state: initial, locked: initialLock, pinConfigured }: Bootstrap) {
  const router = useRouter();
  const lockState = useLock(initialLock);
  const { locked } = lockState;
  const tab = computed<TabId>(() =>
    locked.value ? "clock" : (router.currentRoute.value.name as TabId),
  );
  const kiosk = kioskChild();
  const transport = usePanelState(initial, tab, locked, kiosk);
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
      if (kiosk) kiosk.tabs.locked();
      else lockState.rememberTab();
      if (router.currentRoute.value.name !== "clock") await router.replace({ name: "clock" });
    } else if (!kiosk) {
      const back = lockState.consumeTab();
      if (back) await router.replace(back);
      if (!locked.value) transport.refresh(true);
    }
  });
  // Post-flush: the lock and routed DOM must reflect this exact hello before
  // the parent can reveal them. Restoring another tab requires its own hello.
  if (kiosk)
    watch(
      transport.receivedHello,
      (matched) => {
        if (!matched) return;
        if (!locked.value) {
          const back = kiosk.tabs.confirmed(tab.value);
          if (back) {
            void router.replace({ name: back });
            return;
          }
        }
        kiosk.ready();
      },
      { flush: "post" },
    );
  const reloadPage = () => {
    if (kiosk) kiosk.reload();
    else location.reload();
  };
  watch(tab, (value) => {
    if (typeof document !== "undefined") document.title = tabTitle(value);
  });
  return {
    tab,
    reloadPage,
    ...lockState,
    ...transport,
    ...actions,
    displayNow,
    pinConfigured,
    usageDetail,
  };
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
