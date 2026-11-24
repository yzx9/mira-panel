<script setup vapor lang="ts">
// Rail previews are a glance, not a second dashboard. The LLM entry keeps
// its two used percentages side by side; missing pools stay "—", never 0%.
import { computed } from "vue";
import RailLink from "./RailLink.vue";
import {
  fmtMonthDay,
  fmtTime,
  fmtWeekday,
  activeFocusReadout,
  focusReviewMinutes,
} from "@mira-panel/shared";
import type { CodexState, FocusState, GlmState, TodayState } from "@mira-panel/shared";

const props = defineProps<{
  glm: GlmState;
  codex: CodexState;
  today: TodayState;
  focus: FocusState;
  /** Client clock (starts at the server timestamp, ticks per minute). */
  clockNow: number;
  /** The locked panel ignores taps on the data tabs. */
  locked: boolean;
  notice: string | null;
}>();

const emit = defineEmits<{ "refresh-data": []; "reload-page": []; "toggle-lock": [] }>();

const clockPreview = computed(() => fmtTime(new Date(props.clockNow)));
const clockSub = computed(
  () => `${fmtMonthDay(new Date(props.clockNow))} ・ ${fmtWeekday(new Date(props.clockNow))}`,
);

const quotaPreviews = computed(() => [
  { name: "GLM", window: "5 小时窗口", used: props.glm.fiveHour?.pct, stale: props.glm.stale },
  {
    name: "OpenAI",
    window: "本周窗口",
    used: props.codex.secondary?.usedPct,
    stale: props.codex.stale,
  },
]);

const todayCount = computed(() => String(props.today.count ?? "—"));
const focusPreview = computed(() => {
  const focus = props.focus;
  if (!props.locked && focus.review)
    return { label: "待确认", minutes: focusReviewMinutes(focus.review) };
  const timer = activeFocusReadout(focus, props.clockNow);
  return timer && { label: timer.label, minutes: String(timer.elapsed) };
});
</script>

<template>
  <div class="rail">
    <nav aria-label="面板页面">
      <RailLink tab="clock" :locked="locked">
        <span class="tab-label">时钟</span>
        <span class="tab-preview">{{ clockPreview }}</span>
        <span class="tab-sub">{{ clockSub }}</span>
      </RailLink>
      <RailLink tab="today" :locked="locked">
        <span class="tab-label">今天</span>
        <span class="today-preview">
          <span class="today-preview-count">
            <span class="tab-preview">{{ todayCount }}<span class="unit">项</span></span>
            <span class="tab-sub">未完成待办</span>
          </span>
          <span v-if="focusPreview" class="today-preview-focus">
            <span v-if="focusPreview.minutes !== null" class="today-preview-time">
              <b>{{ focusPreview.minutes }}</b> 分钟
            </span>
            <span class="tab-sub">{{ focusPreview.label }}</span>
          </span>
        </span>
      </RailLink>
      <RailLink tab="glm" :locked="locked">
        <span class="tab-label">LLM 用量</span>
        <span class="llm-preview">
          <span v-for="quota in quotaPreviews" :key="quota.name" class="llm-preview-column">
            <span class="llm-preview-heading">
              <b class="llm-preview-name">{{ quota.name }}</b>
              <span class="llm-preview-window">{{ quota.window }}</span>
            </span>
            <span class="llm-preview-value"
              ><b>{{ quota.used ?? "—" }}</b
              ><span>% 已用</span></span
            >
            <span v-if="quota.stale" class="llm-preview-status">数据过期</span>
          </span>
        </span>
      </RailLink>
    </nav>
    <div class="rail-footer">
      <p class="rail-notice" role="status">{{ notice }}</p>
      <div class="rail-actions" role="group" aria-label="面板操作">
        <button class="rail-refresh" :disabled="locked" type="button" @click="emit('refresh-data')">
          刷新数据
        </button>
        <button type="button" @click="emit('reload-page')">刷新页面</button>
        <button type="button" @click="emit('toggle-lock')">
          {{ locked ? "解锁" : "锁定" }}
        </button>
      </div>
    </div>
  </div>
</template>
