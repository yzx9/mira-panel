<script setup vapor lang="ts">
import { computed, inject, ref, watch } from "vue";
import { providePanel, takeBootstrapKey } from "./panel";
import RouteOutlet from "./RouteOutlet.vue";
import PinPad from "./components/PinPad.vue";
import PanelLayout from "./components/PanelLayout.vue";
import ClockDetail from "./components/clock/ClockDetail.vue";
import UsageDetailsDialog from "./components/glm/UsageDetailsDialog.vue";

const takeBootstrap = inject(takeBootstrapKey);
if (!takeBootstrap) throw new Error("Panel bootstrap provider missing");
const {
  tab,
  state,
  locked,
  lock,
  unlock,
  pinConfigured,
  refreshData,
  refreshNotice,
  connectionNotice,
  taskNotice,
  displayNow,
  usageDetail,
  hasTopic,
} = providePanel(takeBootstrap());
const panelNotice = ref<string | null>(null);
const railNotice = computed(
  () =>
    panelNotice.value ??
    connectionNotice.value ??
    taskNotice.value ??
    refreshNotice.value ??
    (tab.value === "today" && hasTopic("today:full") && !state.value.today.ok
      ? state.value.today.error
      : null),
);
const pinNotice = ref<string | null>(null);
const pinPad = ref(false);

function closePinPad(): void {
  pinPad.value = false;
  pinNotice.value = null;
}

watch(locked, (value) => {
  if (!value) closePinPad();
});
watch(tab, () => {
  panelNotice.value = null;
});

// While locked, data refresh is silently ignored — the unlock pad and the
// page-reload button are the only controls that still do anything.
function onRefreshData(): void {
  if (locked.value) return;
  panelNotice.value = null;
  taskNotice.value = null;
  refreshData();
}

// Deliberately NOT gated on locked: the lease lives on the server and a
// locked GET redirects to the clock page, so a reload just lands back on
// the locked clock — safe recovery for a wedged page (ghosted e-paper, a
// stuck socket) that neither leaks data nor disturbs the lock.
function reloadPage(): void {
  location.reload();
}

function onToggleLock(): void {
  panelNotice.value = null;
  if (locked.value) {
    pinPad.value = true;
    return;
  }
  // Locking without a configured PIN would lock the panel out of reach.
  if (!pinConfigured) {
    panelNotice.value = "未配置解锁 PIN";
    return;
  }
  void lock(); // POST first, then the watch navigates to the clock page
}

const pinRequestPending = ref(false);
async function onPinSubmit(pin: string): Promise<void> {
  if (pinRequestPending.value) return;
  pinRequestPending.value = true;
  pinNotice.value = null;
  try {
    const outcome = await unlock(pin);
    if (outcome === "ok") {
      closePinPad(); // success also navigates/refreshes via the watch
    } else if (pinPad.value && locked.value) {
      if (outcome === "unconfigured") {
        closePinPad();
        panelNotice.value = "未配置解锁 PIN";
      } else {
        pinNotice.value = outcome === "wrong" ? "密码错误" : "⚠ 请求失败";
      }
    }
  } finally {
    pinRequestPending.value = false;
  }
}
</script>

<template>
  <PanelLayout
    :tab="tab"
    :state="state"
    :clock-now="displayNow"
    :locked="locked"
    :notice="railNotice"
    :pin-open="pinPad"
    @refresh-data="onRefreshData"
    @reload-page="reloadPage"
    @toggle-lock="onToggleLock"
  >
    <ClockDetail v-if="locked" />
    <RouteOutlet v-else />
    <template #overlays>
      <PinPad
        v-if="pinPad"
        :notice="pinNotice"
        :pending="pinRequestPending"
        @input="pinNotice = null"
        @submit="onPinSubmit"
        @cancel="closePinPad"
      />
      <UsageDetailsDialog
        v-if="usageDetail && !locked"
        :kind="usageDetail"
        :glm="state.glm"
        :now="state.now"
        @close="usageDetail = null"
      />
    </template>
  </PanelLayout>
</template>
