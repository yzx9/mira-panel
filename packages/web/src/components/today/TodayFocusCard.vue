<script setup vapor lang="ts">
import { computed } from "vue";
import {
  fmtMonthDay,
  fmtTime,
  focusReadout,
  focusReviewMinutes,
  taskReminder,
  type FocusState,
  type TodayState,
  type TrackerState,
} from "@mira-panel/shared";
import type { TodayTaskAction } from "../../taskAction.ts";

const props = defineProps<{
  today: TodayState;
  tracker: TrackerState;
  focus: FocusState;
  now: number;
  blocked: boolean;
  taskAction: TodayTaskAction;
}>();
const emit = defineEmits<{
  start: [id: string];
  review: [startedAt: number, decision: "credit" | "ignore"];
  schedule: [kind: "snooze" | "clear-time", id: string, scheduledAt: number];
}>();
const rows = computed(() => props.today.rows ?? []);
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
      : props.focus.waitingSince !== undefined
        ? "等待下一项"
        : "未在计时",
);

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
          补记并继续原任务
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
        <button
          type="button"
          :disabled="!trackingAvailable"
          @click="emit('start', reminder.task.id)"
        >
          立刻开始
        </button>
        <button type="button" :disabled="blocked" @click="updateSchedule('snooze')">
          推迟 15 分钟
        </button>
        <button type="button" :disabled="blocked" @click="updateSchedule('clear-time')">
          取消时间
        </button>
      </div>
    </div>
  </section>
</template>
