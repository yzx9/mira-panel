<script setup vapor lang="ts">
import type { PanelState, TabId } from "@mira-panel/shared";
import TabRail from "./TabRail.vue";

defineProps<{
  tab: TabId;
  state: PanelState;
  clockNow: number;
  locked: boolean;
  notice: string | null;
  pinOpen: boolean;
}>();
const emit = defineEmits<{ "refresh-data": []; "reload-page": []; "toggle-lock": [] }>();
</script>

<template>
  <!-- Keep the rail and main as direct .screen grid children. Overlays are out of flow. -->
  <TabRail
    :tab="tab"
    :glm="state.glm"
    :codex="state.codex"
    :today="state.today"
    :focus="state.focus"
    :clock-now="clockNow"
    :locked="locked"
    :notice="notice"
    :inert="pinOpen"
    @refresh-data="emit('refresh-data')"
    @reload-page="emit('reload-page')"
    @toggle-lock="emit('toggle-lock')"
  />
  <main :class="{ 'llm-main': tab === 'glm', 'today-main': tab === 'today' }" :inert="pinOpen">
    <slot />
  </main>
  <slot name="overlays" />
</template>
