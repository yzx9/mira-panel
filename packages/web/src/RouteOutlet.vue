<script setup vapor lang="ts">
// Stands in for vue-router's RouterView, which has no server-renderable Vapor
// version yet: vue-router/experimental/vapor ships a client-only component
// (no ssrRender), and the VDOM one would keep the VDOM renderer in the bundle.
// The panel has one flat route level and no route props, so the matched
// record's component is all an outlet needs here.
import { computed, type Component } from "vue";
import { useRoute } from "vue-router";

const route = useRoute();
const view = computed(() => route.matched[0]?.components?.default as Component | undefined);
</script>

<template>
  <component :is="view" />
</template>
