<script setup vapor lang="ts">
import { computed, onScopeDispose, ref, shallowReactive, watch } from "vue";
import {
  COMPLETION_GRACE_MS,
  TODAY_PAGE_ROWS,
  fmtMonthDay,
  fmtTime,
  focusReadout,
  focusReviewMinutes,
  taskReminder,
  todayLists,
  type FocusState,
  type TodayState,
  type TodayStatsState,
  type TodayTask,
  type TrackerState,
} from "@mira-panel/shared";
import type { TodayTaskAction } from "../taskAction.ts";
import TodaySummary from "./TodaySummary.vue";

const props = defineProps<{
  today: TodayState;
  history: TodayStatsState | null;
  tracker: TrackerState;
  focus: FocusState;
  now: number;
  blocked: boolean;
  taskAction: TodayTaskAction;
}>();
const emit = defineEmits<{
  review: [startedAt: number, decision: "credit" | "ignore"];
  schedule: [kind: "snooze" | "clear-time", id: string, scheduledAt: number];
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
const lists = computed(() => {
  const live = todayLists(rows.value, props.tracker.current, props.now);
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
const readout = computed(() => focusReadout(props.focus, props.now));
const review = computed(() => props.focus.review);
const reviewWindow = computed(() => {
  const item = review.value;
  if (!item || item.endedAt === null) return "";
  const start = new Date(item.startedAt);
  const end = new Date(item.endedAt);
  const endDate = fmtMonthDay(end);
  const startDate = fmtMonthDay(start);
  return `${startDate} ${fmtTime(start)}–${start.toDateString() === end.toDateString() ? "" : `${endDate} `}${fmtTime(end)} · ${focusReviewMinutes(item)} 分钟`;
});
const reminder = computed(() =>
  props.today.ok ? taskReminder(rows.value, props.tracker.current?.id ?? null, props.now) : null,
);
const trackingAvailable = computed(() => props.tracker.ok && !props.blocked);
const restVisible = computed(
  () =>
    props.tracker.current !== null ||
    props.focus.phase === "work" ||
    props.focus.phase === "uncertain",
);
const trackerLabel = computed(() =>
  !props.tracker.ok || props.focus.phase === "uncertain"
    ? "计时状态未确认"
    : props.tracker.current
      ? "正在计时"
      : "未在计时",
);
function turn(delta: number): void {
  pages.value[view.value] = Math.min(Math.max(currentPage.value + delta, 1), total.value);
}

function updateSchedule(kind: "snooze" | "clear-time"): void {
  const item = reminder.value;
  if (item) emit("schedule", kind, item.task.id, item.scheduledAt);
}
</script>

<template>
  <section class="card wide focus-card" aria-label="番茄钟">
    <div v-if="review && review.endedAt !== null" class="focus-review" aria-label="锁屏时段待确认">
      <h1>{{ review.status === "check-sp" ? "计时待核对" : "锁屏时段" }}</h1>
      <p>
        {{ reviewWindow }}<template v-if="review.taskTitle"> · {{ review.taskTitle }}</template>
      </p>
      <div class="focus-review-actions">
        <button
          type="button"
          :disabled="blocked || !review.canCredit"
          @click="emit('review', review.startedAt, 'credit')"
        >
          记到原任务
        </button>
        <button
          type="button"
          :disabled="blocked"
          @click="emit('review', review.startedAt, 'ignore')"
        >
          忽略
        </button>
      </div>
    </div>
    <h1 v-else class="focus-number">
      {{ readout.elapsed }}<span> / {{ readout.target }} 分钟</span>
    </h1>
    <p class="focus-meta">
      <b>{{ readout.label }}</b>
      <b v-if="readout.advice" class="focus-advice">{{ readout.advice }}</b>
      <span
        >{{ trackerLabel
        }}<template v-if="tracker.current">：{{ tracker.current.title }}</template></span
      >
    </p>
    <button
      v-if="restVisible"
      class="focus-rest"
      :disabled="!trackingAvailable"
      @click="taskAction('pause')"
    >
      休息一下
    </button>
    <div class="focus-reminder">
      <div class="focus-reminder-copy" role="status">
        <template v-if="reminder">
          <p :title="reminder.label">
            <b>{{ reminder.due ? "已到开始时间" : "即将开始" }}</b> {{ reminder.label }}
          </p>
          <span v-if="reminder.others">另有 {{ reminder.others }} 项</span>
        </template>
      </div>
      <div v-if="reminder" class="focus-reminder-actions">
        <button type="button" :disabled="blocked" @click="updateSchedule('snooze')">
          推迟 15 分钟
        </button>
        <button type="button" :disabled="blocked" @click="updateSchedule('clear-time')">
          取消时间
        </button>
      </div>
    </div>
  </section>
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
                @click="taskAction('start', task.id)"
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
