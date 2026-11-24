<script setup vapor lang="ts">
import type { Health } from "@mira-panel/shared";

defineProps<{ title: string; tag: string | null; source: Health }>();
</script>

<template>
  <div class="source-heading">
    <h2>
      {{ title }} <span v-if="tag" class="tag">{{ tag }}</span>
    </h2>
    <span class="source-meta">
      <template v-if="source.stale">⚠ 数据过期 ・ </template>更新于 {{ source.fetchedAt }}
    </span>
  </div>
</template>
