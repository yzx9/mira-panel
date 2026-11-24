<script setup vapor lang="ts">
// LLM tab body: GLM summary, Codex quotas and the two provider cards.
// Breakdown dialogs are owned by App so they overlay the fixed canvas.
import { usePanel } from "../../panel";
import PendingCard from "../PendingCard.vue";
import CodexCard from "./CodexCard.vue";
import DeepSeekCard from "./DeepSeekCard.vue";
import GlmSummaryCard from "./GlmSummaryCard.vue";
import TavilyCard from "./TavilyCard.vue";
const { state, hasTopic, usageDetail } = usePanel();
</script>

<template>
  <GlmSummaryCard
    v-if="hasTopic('glm:quota') || hasTopic('glm:usage')"
    :glm="state.glm"
    :now="state.now"
    :waiting-quota="!hasTopic('glm:quota')"
    :waiting-usage="!hasTopic('glm:usage')"
    @details="usageDetail = $event"
  />
  <PendingCard v-else class="wide llm-card" title="GLM 用量" />
  <CodexCard v-if="hasTopic('codex:full')" :codex="state.codex" :now="state.now" />
  <PendingCard v-else class="wide llm-card" title="OpenAI Codex" />
  <DeepSeekCard v-if="hasTopic('deepseek')" :ds="state.deepseek" />
  <PendingCard v-else title="DeepSeek 余额" />
  <TavilyCard v-if="hasTopic('tavily')" :tv="state.tavily" :now="state.now" />
  <PendingCard v-else title="Tavily 积分" />
</template>
