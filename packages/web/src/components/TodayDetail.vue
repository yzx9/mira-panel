<script setup vapor lang="ts">
import { usePanel } from "../panel";
import PendingCard from "./PendingCard.vue";
import TodayFocusCard from "./today/TodayFocusCard.vue";
import TodayTaskList from "./today/TodayTaskList.vue";

const { state, displayNow, hasTopic, blocked, onTaskAction, onReview, onSchedule } = usePanel();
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
    @review="onReview"
    @schedule="onSchedule"
  />
  <PendingCard v-else class="wide focus-card" title="番茄钟" />
  <TodayTaskList
    v-if="hasTopic('today:full')"
    :today="state.today"
    :history="state.todayStats"
    :tracker="state.tracker"
    :now="displayNow"
    :blocked="blocked"
    :task-action="onTaskAction"
  />
  <PendingCard v-else class="wide today-list" title="今日待办" />
</template>
