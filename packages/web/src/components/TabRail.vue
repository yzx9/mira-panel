<script setup vapor lang="ts">
// Rail previews are a glance, not a second dashboard. The LLM entry keeps
// its two used percentages side by side; missing pools stay "—", never 0%.
import { computed } from "vue";
import {
  fmtMonthDay,
  fmtTime,
  fmtWeekday,
  activeFocusReadout,
  focusReviewMinutes,
} from "@mira-panel/shared";
import type { CodexState, FocusState, GlmState, TabId, TodayState } from "@mira-panel/shared";

const props = defineProps<{
  tab: TabId;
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

function guard(e: MouseEvent, target: TabId): void {
  // Deliberately silent: a locked panel ignores taps on the data tabs — no
  // hint, no toast. The lock only ever speaks through the rail toggle.
  if (props.locked && target !== "clock") e.preventDefault();
}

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
      <a class="tab" :aria-current="tab === 'clock' ? 'page' : undefined" href="/">
        <span class="tab-label">时钟</span>
        <span class="tab-preview">{{ clockPreview }}</span>
        <span class="tab-sub">{{ clockSub }}</span>
      </a>
      <a
        class="tab"
        :aria-current="tab === 'today' ? 'page' : undefined"
        href="/today"
        @click="guard($event, 'today')"
      >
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
      </a>
      <a
        class="tab"
        :aria-current="tab === 'glm' ? 'page' : undefined"
        href="/glm"
        @click="guard($event, 'glm')"
      >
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
      </a>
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
