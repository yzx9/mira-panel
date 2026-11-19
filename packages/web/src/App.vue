<script setup vapor lang="ts">
// The rail and main are the two in-flow roots of this fragment and must be
// direct .screen grid children. The optional overlays are out of flow.
import { ref, watch } from "vue";
import type { PanelState, TabId, TaskRow, VikunjaState } from "@mira-panel/shared";
import PinPad from "./components/PinPad.vue";
import TabRail from "./components/TabRail.vue";
import ClockDetail from "./components/clock/ClockDetail.vue";
import GlmDetail from "./components/glm/GlmDetail.vue";
import UsageDetailsDialog from "./components/glm/UsageDetailsDialog.vue";
import type { UsageDetailKind } from "./components/glm/usageDetails.ts";
import VikunjaDetail from "./components/vikunja/VikunjaDetail.vue";
import { useClock } from "./composables/useClock";
import { useLock } from "./composables/useLock";
import { usePanelState } from "./composables/usePanelState";

const props = defineProps<{
  tab: TabId;
  initial: PanelState;
  locked: boolean;
  /** SSR flag: locking is refused (flash, not lock) without a configured PIN. */
  pinConfigured: boolean;
}>();

const { clockNow } = useClock(props.initial.now);
const { locked, lock, unlock, rememberTab, consumeTab } = useLock(props.locked);
// Remote transitions (another client, lease expiry, reconnect hello) land in
// the same reactive flag the local buttons flip — one watch owns the effects.
const { state, refreshNotice, connectionNotice, refresh } = usePanelState(
  props.initial,
  props.tab,
  (v) => {
    locked.value = v;
  },
);
const panelNotice = ref<string | null>(null);
const taskNotice = ref<string | null>(null);
const pinNotice = ref<string | null>(null);
const pinPad = ref(false);

function closePinPad(): void {
  pinPad.value = false;
  pinNotice.value = null;
}

const usageDetail = ref<UsageDetailKind | null>(null);
function showUsageDetail(kind: UsageDetailKind): void {
  if (!locked.value) usageDetail.value = kind;
}

// Every lock transition, whatever its origin, funnels through here: locking
// remembers the data tab we leave and collapses to the clock page; unlocking
// pulls fresh data immediately (upstream floors make that cheap) and returns
// to the remembered tab when there is one.
watch(locked, (v) => {
  if (v) {
    usageDetail.value = null;
    rememberTab();
    if (props.tab !== "clock") location.assign("/");
  } else {
    closePinPad();
    refresh(true);
    const back = consumeTab();
    if (back && back !== location.pathname) location.assign(back);
  }
});

// While locked, data refresh is silently ignored — the unlock pad and the
// page-reload button are the only controls that still do anything.
function onRefreshData(): void {
  if (locked.value) return;
  panelNotice.value = null;
  refresh(true);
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
  if (!props.pinConfigured) {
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

// Tasks being completed right now: copy-on-write so every mutation swaps the
// whole ref, and two concurrent completions on different rows never mask
// each other (a single pending id would — a lit-but-dead checkbox is a lie).
const pendingDone = ref(new Set<number>());

// Known accepted race: an update push whose server-side fetch started just
// before the write can land after this splice and resurrect the completed
// row — but the write route force-refreshes through the hub (draining that
// very fetch first), so the corrected push follows within the same burst
// and self-heals immediately.
async function onTaskDone(task: TaskRow): Promise<void> {
  // Defense in depth: the server already redirects /vikunja to the clock (and
  // 403s the write route) while locked — this guard covers the gap between
  // hydration and any navigation race.
  if (locked.value) return;
  taskNotice.value = null;
  pendingDone.value = new Set(pendingDone.value).add(task.id);
  try {
    const res = await fetch(`/api/vikunja/tasks/${task.id}/done`, {
      method: "POST",
      headers: { "X-Panel-Write": "1" },
    });
    if (!res.ok) {
      taskNotice.value =
        res.status === 403
          ? "⚠ 面板已锁定"
          : res.status === 502
            ? "⚠ Token 无写权限"
            : "⚠ 完成失败";
      return;
    }
    state.value = { ...state.value, vikunja: (await res.json()) as VikunjaState };
    const title = task.title.length > 16 ? `${task.title.slice(0, 16)}…` : task.title;
    taskNotice.value = `✓ 已完成 ${title}`;
  } catch {
    taskNotice.value = "⚠ 请求失败";
  } finally {
    const next = new Set(pendingDone.value);
    next.delete(task.id);
    pendingDone.value = next;
  }
}
</script>

<template>
  <TabRail
    :tab="tab"
    :glm="state.glm"
    :codex="state.codex"
    :vikunja="state.vikunja"
    :clock-now="clockNow"
    :locked="locked"
    :notice="panelNotice ?? connectionNotice ?? refreshNotice"
    :inert="pinPad"
    @refresh-data="onRefreshData"
    @reload-page="reloadPage"
    @toggle-lock="onToggleLock"
  />
  <main :class="{ 'llm-main': tab === 'glm' }" :inert="pinPad">
    <ClockDetail v-if="tab === 'clock'" :clock-now="clockNow" />
    <GlmDetail
      v-else-if="tab === 'glm'"
      :glm="state.glm"
      :codex="state.codex"
      :now="state.now"
      :deepseek="state.deepseek"
      :tavily="state.tavily"
      @details="showUsageDetail"
    />
    <VikunjaDetail
      v-else
      :vikunja="state.vikunja"
      :locked="locked"
      :pending-done="pendingDone"
      :notice="taskNotice"
      @done="onTaskDone"
    />
  </main>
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
