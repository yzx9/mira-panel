<script setup vapor lang="ts">
import { computed, ref } from "vue";
import {
  TODAY_PAGE_ROWS,
  focusReadout,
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
  action: [kind: "done" | "start" | "pause" | "resume" | "stop", id?: string];
}>();
const rows = computed(() => props.today.rows ?? []);
const page = ref(1);
const total = computed(() => Math.max(1, Math.ceil(rows.value.length / TODAY_PAGE_ROWS)));
const currentPage = computed(() => Math.min(page.value, total.value));
const visible = computed(() =>
  rows.value.slice((currentPage.value - 1) * TODAY_PAGE_ROWS, currentPage.value * TODAY_PAGE_ROWS),
);
const readout = computed(() => focusReadout(props.focus, props.now));
const reminder = computed(() =>
  props.today.ok ? upcomingTask(rows.value, props.tracker.current?.id ?? null, props.now) : null,
);
const trackingAvailable = computed(() => props.tracker.ok && !props.blocked);
const stopVisible = computed(() => props.tracker.current !== null || props.focus.phase !== "idle");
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
    <h1 class="focus-number">
      {{ readout.elapsed }}<span> / {{ readout.target }} 分钟</span>
    </h1>
    <p class="focus-meta">
      <b>{{ readout.label }}</b>
      <b v-if="readout.advice" class="focus-advice">{{ readout.advice }}</b>
      <span v-if="focus.resumeTask && tracker.ok && !tracker.current"
        >待继续：{{ focus.resumeTask.title }}</span
      >
      <span v-else
        >{{ trackerLabel
        }}<template v-if="tracker.current">：{{ tracker.current.title }}</template></span
      >
    </p>
    <div v-if="stopVisible" class="focus-controls">
      <button
        v-if="focus.phase === 'work'"
        :disabled="!trackingAvailable"
        @click="emit('action', 'pause')"
      >
        暂停
      </button>
      <button
        v-else-if="focus.phase === 'break' && focus.resumeTask"
        :disabled="!trackingAvailable"
        :title="focus.resumeTask.title"
        @click="emit('action', 'resume')"
      >
        继续
      </button>
      <button :disabled="!trackingAvailable" @click="emit('action', 'stop')">停止</button>
    </div>
    <div class="focus-reminder" role="status">
      <template v-if="reminder">
        <p><b>即将开始</b> {{ reminder.label }}</p>
        <button :disabled="!trackingAvailable" @click="emit('action', 'start', reminder.task.id)">
          开始此任务
        </button>
      </template>
    </div>
  </section>
  <section class="card wide today-list" aria-label="今日待办">
    <table class="rows">
      <tbody>
        <tr v-if="visible.length === 0">
          <td class="empty" colspan="4">{{ today.rows === null ? "无法读取待办" : "暂无待办" }}</td>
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
          <td>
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
