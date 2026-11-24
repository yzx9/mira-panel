<script setup vapor lang="ts">
import { computed } from "vue";
import { useLink } from "vue-router";
import type { TabId } from "@mira-panel/shared";

const props = defineProps<{ tab: TabId; locked: boolean }>();
const { href, navigate, isExactActive } = useLink({ to: computed(() => ({ name: props.tab })) });
function follow(event: MouseEvent) {
  if (props.locked && props.tab !== "clock") event.preventDefault();
  else void navigate(event); // Router preserves modifier clicks and new-tab behavior.
}
</script>

<template>
  <a class="tab" :href="href" :aria-current="isExactActive ? 'page' : undefined" @click="follow"
    ><slot
  /></a>
</template>
