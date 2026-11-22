<script setup vapor lang="ts">
// The rail and main are the two in-flow roots of this fragment and must be
// direct .screen grid children. The optional overlays are out of flow.
import { ref, watch } from "vue";
import type { PanelState, TabId } from "@mira-panel/shared";
import type { TaskActionReceipt, TodayTaskAction } from "./taskAction.ts";
import PinPad from "./components/PinPad.vue";
import TabRail from "./components/TabRail.vue";
import ClockDetail from "./components/clock/ClockDetail.vue";
import GlmDetail from "./components/glm/GlmDetail.vue";
import UsageDetailsDialog from "./components/glm/UsageDetailsDialog.vue";
import type { UsageDetailKind } from "./components/glm/usageDetails.ts";
import TodayDetail from "./components/TodayDetail.vue";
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
  taskNotice.value = null;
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

const taskPending = ref(false);

const onTaskAction: TodayTaskAction = (...[kind, id, undoToken]) => {
  const path =
    kind === "pause" ? "/api/today/pause" : `/api/today/tasks/${encodeURIComponent(id)}/${kind}`;
  return postTaskAction(path, kind === "undo-done" ? { undoToken } : undefined);
};

type ReviewRequest = { startedAt: number; decision: "credit" | "ignore" };
type ScheduleRequest = { scheduledAt: number };

async function onReview(startedAt: number, decision: ReviewRequest["decision"]): Promise<void> {
  await postTaskAction("/api/today/review", { startedAt, decision });
}

async function onSchedule(
  kind: "snooze" | "clear-time",
  id: string,
  scheduledAt: number,
): Promise<void> {
  await postTaskAction(`/api/today/tasks/${encodeURIComponent(id)}/${kind}`, { scheduledAt });
}

async function postTaskAction(
  path: string,
  body?: ReviewRequest | ScheduleRequest | { undoToken: string },
): Promise<TaskActionReceipt | null> {
  if (locked.value || taskPending.value || connectionNotice.value) return null;
  taskPending.value = true;
  taskNotice.value = null;
  const review = body && "decision" in body ? body : undefined;
  const crediting = review?.decision === "credit";
  try {
    const headers: Record<string, string> = { "X-Panel-Write": "1" };
    if (body) headers["Content-Type"] = "application/json";
    const res = await fetch(path, {
      method: "POST",
      headers,
      body: body && JSON.stringify(body),
      keepalive: true,
    });
    const { result, undoToken } = (await res.json().catch(() => null)) ?? {};
    if (res.ok && result === "ok") return typeof undoToken === "string" ? { undoToken } : {};
    if (res.status === 403) taskNotice.value = "面板已锁定";
    else if (result === "undo-conflict") taskNotice.value = "已无法撤销，请查看 SP";
    else if (result === "credit-conflict") taskNotice.value = "无法补记，请核对 SP";
    else if (result === "schedule-conflict") taskNotice.value = "计划时间已更改，请核对 SP";
    else if (res.status === 409) taskNotice.value = "另一操作正在处理";
    else if (result === "save-failed")
      taskNotice.value = crediting ? "补记状态未保存，请核对 SP" : "操作已生效，但番茄状态未保存";
    else if (result === "refresh-failed") taskNotice.value = "操作已提交，状态尚未确认";
    else if (result === "uncertain")
      taskNotice.value = crediting ? "补记结果未确认，请核对 SP" : "操作结果未确认，请查看 SP";
    else taskNotice.value = review ? "无法处理该时段" : "操作失败，请检查 SP";
  } catch {
    taskNotice.value = crediting
      ? "补记结果未确认，请核对 SP"
      : review
        ? "无法处理该时段"
        : "操作结果未确认，请查看 SP";
  } finally {
    taskPending.value = false;
  }
  return null;
}
</script>

<template>
  <TabRail
    :tab="tab"
    :glm="state.glm"
    :codex="state.codex"
    :today="state.today"
    :focus="state.focus"
    :clock-now="Math.max(clockNow, state.now)"
    :locked="locked"
    :notice="
      panelNotice ??
      connectionNotice ??
      taskNotice ??
      refreshNotice ??
      (tab === 'today' && !state.today.ok ? state.today.error : null)
    "
    :inert="pinPad"
    @refresh-data="onRefreshData"
    @reload-page="reloadPage"
    @toggle-lock="onToggleLock"
  />
  <main :class="{ 'llm-main': tab === 'glm', 'today-main': tab === 'today' }" :inert="pinPad">
    <ClockDetail
      v-if="tab === 'clock'"
      :clock-now="Math.max(clockNow, state.now)"
      :focus="state.focus"
    />
    <GlmDetail
      v-else-if="tab === 'glm'"
      :glm="state.glm"
      :codex="state.codex"
      :now="state.now"
      :deepseek="state.deepseek"
      :tavily="state.tavily"
      @details="showUsageDetail"
    />
    <TodayDetail
      v-else
      :today="state.today"
      :history="state.todayStats"
      :tracker="state.tracker"
      :focus="state.focus"
      :now="Math.max(clockNow, state.now)"
      :blocked="locked || taskPending || connectionNotice !== null"
      :task-action="onTaskAction"
      @review="onReview"
      @schedule="onSchedule"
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
