<script setup vapor lang="ts">
import type { FocusState, TodayState, TodayStatsState, TrackerState } from "@mira-panel/shared";
import type { TodayTaskAction } from "../taskAction.ts";
import TodayFocusCard from "./today/TodayFocusCard.vue";
import TodayTaskList from "./today/TodayTaskList.vue";

defineProps<{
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
</script>

<template>
  <TodayFocusCard
    :today="today"
    :tracker="tracker"
    :focus="focus"
    :now="now"
    :blocked="blocked"
    :task-action="taskAction"
    @review="(startedAt, decision) => emit('review', startedAt, decision)"
    @schedule="(kind, id, scheduledAt) => emit('schedule', kind, id, scheduledAt)"
  />
  <TodayTaskList
    :today="today"
    :history="history"
    :tracker="tracker"
    :now="now"
    :blocked="blocked"
    :task-action="taskAction"
  />
</template>
