<script setup vapor lang="ts">
import { computed, onScopeDispose, ref, shallowReactive, watch } from "vue";
import {
  COMPLETION_GRACE_MS,
  TODAY_PAGE_ROWS,
  todayLists,
  type TodayState,
  type TodayStatsState,
  type TodayTask,
  type TrackerState,
} from "@mira-panel/shared";
import { useRecentStarts } from "../../composables/useRecentStarts.ts";
import type { TodayTaskAction } from "../../taskAction.ts";
import TodaySummary from "../TodaySummary.vue";

const props = defineProps<{
  today: TodayState;
  history: TodayStatsState | null;
  tracker: TrackerState;
  now: number;
  blocked: boolean;
  taskAction: TodayTaskAction;
}>();
const rows = computed(() => props.today.rows ?? []);
type ListView = "main" | "later";
const view = ref<ListView>("main");
type HeldRow = {
  task: TodayTask;
  view: ListView;
  index: number;
  phase: "saving" | "done" | "undoing";
  timer?: number;
  undoToken?: string;
};
const held = shallowReactive(new Map<string, HeldRow>());
const dayEnd = computed(() => {
  const end = props.today.plan?.validUntil;
  return end !== undefined && props.now < end ? end : null;
});
const recent = useRecentStarts(() => dayEnd.value);
const lists = computed(() => {
  const live = todayLists(rows.value, props.tracker.current, props.now, recent.ids.value);
  for (const item of [...held.values()].sort((a, b) => a.index - b.index)) {
    const list = live[item.view];
    const existing = list.findIndex((task) => task.id === item.task.id);
    if (existing !== -1) list.splice(existing, 1);
    list.splice(item.index, 0, item.task);
  }
  return live;
});

async function complete(task: TodayTask): Promise<void> {
  if (props.blocked || !props.today.ok || held.has(task.id)) return;
  // Pin before the POST: the server may push its refreshed list before it replies.
  const item: HeldRow = {
    task,
    view: view.value,
    index: lists.value[view.value].findIndex((row) => row.id === task.id),
    phase: "saving",
  };
  held.set(task.id, item);
  const receipt = await props.taskAction("done", task.id);
  if (!held.has(task.id)) return; // unmounted during the write
  if (receipt) {
    const timer = window.setTimeout(() => held.delete(task.id), COMPLETION_GRACE_MS);
    held.set(task.id, { ...item, phase: "done", timer, undoToken: receipt.undoToken });
  } else {
    held.delete(task.id);
  }
}

async function undo(id: string): Promise<void> {
  const item = held.get(id);
  if (props.blocked || !props.today.ok || item?.phase !== "done" || !item.undoToken) return;
  clearTimeout(item.timer);
  held.set(id, { ...item, phase: "undoing", undoToken: undefined, timer: undefined });
  try {
    await props.taskAction("undo-done", id, item.undoToken);
  } finally {
    // Only the live Today snapshot decides whether the task is back.
    held.delete(id);
  }
}
onScopeDispose(() => {
  for (const item of held.values()) clearTimeout(item.timer);
  held.clear();
});
const pages = ref({ main: 1, later: 1 });
const totals = computed(() => ({
  main: Math.max(1, Math.ceil(lists.value.main.length / TODAY_PAGE_ROWS)),
  later: Math.max(1, Math.ceil(lists.value.later.length / TODAY_PAGE_ROWS)),
}));
watch(totals, ({ main, later }) => {
  pages.value.main = Math.min(pages.value.main, main);
  pages.value.later = Math.min(pages.value.later, later);
});
const total = computed(() => totals.value[view.value]);
const currentPage = computed(() => Math.min(pages.value[view.value], total.value));
const visible = computed(() =>
  lists.value[view.value].slice(
    (currentPage.value - 1) * TODAY_PAGE_ROWS,
    currentPage.value * TODAY_PAGE_ROWS,
  ),
);
const emptyList = computed(() =>
  props.today.rows === null ? "无法读取待办" : view.value === "main" ? "暂无待办" : "暂无稍后任务",
);
const trackingAvailable = computed(() => props.tracker.ok && !props.blocked);
async function start(id: string): Promise<void> {
  const end = dayEnd.value;
  if (!(await props.taskAction("start", id))) return;
  recent.record(id, end);
  pages.value.main = 1;
  view.value = "main";
}
function turn(delta: number): void {
  pages.value[view.value] = Math.min(Math.max(currentPage.value + delta, 1), total.value);
}
</script>

<template>
  <section class="card wide today-list" aria-label="今日待办">
    <table class="rows" :class="{ 'today-page-full': visible.length === TODAY_PAGE_ROWS }">
      <tbody>
        <tr v-if="visible.length === 0">
          <td class="empty" colspan="5">{{ emptyList }}</td>
        </tr>
        <tr v-for="task in visible" :key="task.id">
          <td>
            <button
              v-if="held.get(task.id)?.undoToken"
              type="button"
              :disabled="blocked || !today.ok"
              :aria-label="`撤销完成 ${task.title}`"
              title="再点一次撤销完成"
              @click="undo(task.id)"
            >
              ✓
            </button>
            <span
              v-else-if="held.has(task.id)"
              class="today-completion"
              role="img"
              :aria-label="`${held.get(task.id)?.phase === 'done' ? '已完成' : held.get(task.id)?.phase === 'undoing' ? '正在撤销' : '正在提交'} ${task.title}`"
            >
              {{ held.get(task.id)?.phase === "done" ? "✓" : "…" }}
            </span>
            <button
              v-else
              :disabled="blocked || !today.ok"
              :aria-label="`完成 ${task.title}`"
              @click="complete(task)"
            ></button>
          </td>
          <td class="today-title" :class="{ 'today-child': task.depth > 0 }">
            <span :title="task.title">{{ task.title }}</span>
            <span v-if="task.meta" class="today-task-meta" :title="task.meta">{{ task.meta }}</span>
          </td>
          <td class="today-when">{{ task.when }}</td>
          <td
            class="today-effort"
            title="累计用时 / 预计用时"
            :aria-label="`累计用时 / 预计用时：${task.effort}`"
          >
            {{ task.effort }}
          </td>
          <td class="today-control">
            <template v-if="!held.has(task.id)">
              <button
                v-if="tracker.current?.id !== task.id"
                :disabled="!today.ok || !trackingAvailable"
                :aria-label="`计时 ${task.title}`"
                @click="start(task.id)"
              >
                ▶
              </button>
              <span v-else class="today-tracking">{{ tracker.ok ? "计时中" : "待确认" }}</span>
            </template>
            <span v-else-if="held.get(task.id)?.undoToken" class="today-tracking">可撤销</span>
          </td>
        </tr>
      </tbody>
    </table>
    <footer class="today-footer">
      <TodaySummary :today="today" :history="history" :now="now" />
      <div class="today-controls">
        <div class="today-view-switch" role="group" aria-label="清单类别">
          <button type="button" :aria-pressed="view === 'main'" @click="view = 'main'">待办</button>
          <button type="button" :aria-pressed="view === 'later'" @click="view = 'later'">
            稍后
          </button>
        </div>
        <nav class="today-pagination" aria-label="翻页">
          <button type="button" aria-label="上一页" :disabled="currentPage <= 1" @click="turn(-1)">
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="M18 4 5 12l13 8z" />
            </svg>
          </button>
          <button
            type="button"
            aria-label="下一页"
            :disabled="currentPage >= total"
            @click="turn(1)"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
              <path d="m6 4 13 8-13 8z" />
            </svg>
          </button>
        </nav>
      </div>
    </footer>
  </section>
</template>
