<script setup vapor lang="ts">
import { computed } from "vue";
import { todaySummaryReadout, type TodayState, type TodayStatsState } from "@mira-panel/shared";

const props = defineProps<{ today: TodayState; history: TodayStatsState | null; now: number }>();
const metrics = computed(() => todaySummaryReadout(props.today, props.history, props.now));
</script>

<template>
  <dl class="today-summary" aria-label="今日统计">
    <div v-for="metric in metrics" :key="metric.id" :data-metric="metric.id">
      <dt>
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1.8"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
          focusable="false"
        >
          <template v-if="metric.id === 'completed'">
            <circle cx="12" cy="12" r="9" />
            <path d="m8 12 2.5 2.5L16 9" />
          </template>
          <template v-else-if="metric.id === 'scheduled'">
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <path d="M7 9h1m4 0h5M7 15h1m4 0h5" />
          </template>
          <template v-else-if="metric.id === 'logged'">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 6a6 6 0 0 1 4.24 10.24L12 12Z" fill="currentColor" stroke="none" />
          </template>
          <template v-else>
            <path d="M6 3h12M6 21h12M7 3v4l5 5-5 5v4m10-18v4l-5 5 5 5v4" />
          </template>
        </svg>
        {{ metric.label }}
        <span v-if="metric.stale" class="today-summary-stale" aria-label="数据陈旧" title="数据陈旧"
          >⚠</span
        >
      </dt>
      <dd>
        <b>{{ metric.value }}</b>
        <span v-if="metric.detail">{{ metric.detail }}</span>
      </dd>
    </div>
  </dl>
</template>
