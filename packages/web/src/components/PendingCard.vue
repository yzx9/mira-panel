<script setup vapor lang="ts">
defineProps<{ title: string }>();
</script>

<template>
  <section class="card" :aria-label="title" aria-busy="true">
    <h2>{{ title }}</h2>
    <p role="status">正在加载…</p>
  </section>
</template>
