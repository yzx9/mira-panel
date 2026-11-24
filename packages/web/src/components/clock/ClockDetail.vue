<script setup vapor lang="ts">
// Clock page body: one wide card — the giant minute-hand time is the page,
// the date sits underneath in small print ("2026年10月15日 星期四").
// Everything derives from clockNow, so the midnight tick flips the date too.
import { computed } from "vue";
import { activeFocusReadout, fmtMonthDay, fmtTime, fmtWeekday } from "@mira-panel/shared";

import { usePanel } from "../../panel";

const { state, displayNow } = usePanel();
const timer = computed(() => activeFocusReadout(state.value.focus, displayNow.value));

const time = computed(() => fmtTime(new Date(displayNow.value)));
const dateLine = computed(() => {
  const d = new Date(displayNow.value);
  return `${d.getFullYear()}年${fmtMonthDay(d)} ${fmtWeekday(d)}`;
});
</script>

<template>
  <section class="card wide clock">
    <div class="clock-time">{{ time }}</div>
    <div class="clock-date">
      {{ dateLine }}
      <div v-if="timer" class="clock-focus">
        {{ timer.label }} {{ timer.elapsed }} / {{ timer.target }} 分钟
      </div>
    </div>
  </section>
</template>
