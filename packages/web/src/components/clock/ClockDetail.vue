<script setup vapor lang="ts">
// Clock page body: one wide card — the giant minute-hand time is the page,
// the date sits underneath in small print ("2026年10月15日 星期四").
// Everything derives from clockNow, so the midnight tick flips the date too.
import { computed } from "vue";
import { activeFocusReadout, clockFace } from "@mira-panel/shared";

import { usePanel } from "../../panel";

const { state, displayNow } = usePanel();
const timer = computed(() => activeFocusReadout(state.value.focus, displayNow.value));

const face = computed(() => clockFace(displayNow.value));
</script>

<template>
  <section class="card wide clock">
    <div class="clock-time">{{ face.time }}</div>
    <div class="clock-date">
      {{ face.date }}
      <div v-if="timer" class="clock-focus">
        {{ timer.label }} {{ timer.elapsed }} / {{ timer.target }} 分钟
      </div>
    </div>
  </section>
</template>
