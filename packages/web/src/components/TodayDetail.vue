<script setup vapor lang="ts">
import { computed, ref } from "vue";
import {
  TODAY_PAGE_ROWS,
  fmtMonthDay,
  fmtTime,
  focusReadout,
  focusReviewMinutes,
  upcomingTask,
  type FocusState,
  type TodayState,
  type TrackerState,
} from "@mira-panel/shared";

const props = defineProps<{
  today: TodayState;
  tracker: TrackerState;
  focus: FocusState;
  now: number;
  blocked: boolean;
}>();
const emit = defineEmits<{
  action: [kind: "done" | "start" | "pause", id?: string];
  review: [startedAt: number, decision: "credit" | "ignore"];
}>();
const rows = computed(() => props.today.rows ?? []);
const page = ref(1);
const total = computed(() => Math.max(1, Math.ceil(rows.value.length / TODAY_PAGE_ROWS)));
const currentPage = computed(() => Math.min(page.value, total.value));
const visible = computed(() =>
  rows.value.slice((currentPage.value - 1) * TODAY_PAGE_ROWS, currentPage.value * TODAY_PAGE_ROWS),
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
  props.today.ok ? upcomingTask(rows.value, props.tracker.current?.id ?? null, props.now) : null,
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
  page.value = Math.min(Math.max(currentPage.value + delta, 1), total.value);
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
      @click="emit('action', 'pause')"
    >
      休息一下
    </button>
    <div class="focus-reminder" role="status">
      <p v-if="reminder"><b>即将开始</b> {{ reminder.label }}</p>
    </div>
  </section>
  <section class="card wide today-list" aria-label="今日待办">
    <table class="rows" :class="{ 'today-page-full': visible.length === TODAY_PAGE_ROWS }">
      <tbody>
        <tr v-if="visible.length === 0">
          <td class="empty" colspan="5">{{ today.rows === null ? "无法读取待办" : "暂无待办" }}</td>
        </tr>
        <tr v-for="task in visible" :key="task.id">
          <td>
            <button
              :disabled="blocked || !today.ok"
              :aria-label="`完成 ${task.title}`"
              @click="emit('action', 'done', task.id)"
            ></button>
          </td>
          <td class="today-title" :class="{ 'today-child': task.depth > 0 }">
            <span :title="task.title">{{ task.title }}</span>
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
            <button
              v-if="tracker.current?.id !== task.id"
              :disabled="!today.ok || !trackingAvailable"
              :aria-label="`计时 ${task.title}`"
              @click="emit('action', 'start', task.id)"
            >
              ▶
            </button>
            <span v-else class="today-tracking">{{ tracker.ok ? "计时中" : "待确认" }}</span>
          </td>
        </tr>
      </tbody>
    </table>
    <nav class="pager" aria-label="翻页">
      <button v-if="currentPage > 1" aria-label="上一页" @click="turn(-1)">▲</button>
      <span v-else class="pad" aria-hidden="true"></span>
      <span class="page-ind">{{ currentPage }}/{{ total }}</span>
      <button v-if="currentPage < total" aria-label="下一页" @click="turn(1)">▼</button>
      <span v-else class="pad" aria-hidden="true"></span>
    </nav>
  </section>
</template>
