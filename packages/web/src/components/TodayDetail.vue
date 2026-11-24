<script setup vapor lang="ts">
import { computed, useTemplateRef } from "vue";
import { useRecentStarts } from "../composables/useRecentStarts.ts";
import { usePanel } from "../panel";
import PendingCard from "./PendingCard.vue";
import TodayFocusCard from "./today/TodayFocusCard.vue";
import TodayTaskList from "./today/TodayTaskList.vue";

const { state, displayNow, hasTopic, blocked, onTaskAction, onReview, onSchedule } = usePanel();
const list = useTemplateRef("list");
const dayEnd = computed(() => {
  const end = state.value.today.plan?.validUntil;
  return end !== undefined && displayNow.value < end ? end : null;
});
const { ids: recentStarts, record } = useRecentStarts(() => dayEnd.value);

async function start(id: string): Promise<void> {
  const end = dayEnd.value;
  if (!(await onTaskAction("start", id))) return;
  record(id, end);
  list.value?.showFirstPage();
}
</script>

<template>
  <TodayFocusCard
    v-if="hasTopic('today:focus') && hasTopic('today:tracker')"
    :today="state.today"
    :tracker="state.tracker"
    :focus="state.focus"
    :now="displayNow"
    :blocked="blocked"
    :task-action="onTaskAction"
    @start="start"
    @review="onReview"
    @schedule="onSchedule"
  />
  <PendingCard v-else class="wide focus-card" title="番茄钟" />
  <TodayTaskList
    v-if="hasTopic('today:full')"
    ref="list"
    :recent-starts="recentStarts"
    :today="state.today"
    :history="state.todayStats"
    :tracker="state.tracker"
    :now="displayNow"
    :blocked="blocked"
    :task-action="onTaskAction"
    @start="start"
  />
  <PendingCard v-else class="wide today-list" title="今日待办" />
</template>
