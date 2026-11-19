<script setup vapor lang="ts">
// Full-canvas numeric keypad for the kiosk. Digits never render — only dots;
// the pad clears the digits after every submission, success or failure.
import { computed, onMounted, ref } from "vue";

const props = defineProps<{ notice: string | null; pending: boolean }>();
const emit = defineEmits<{ submit: [pin: string]; cancel: []; input: [] }>();

const PIN_MIN = 4;
const PIN_MAX = 8;
const digits = ref("");
const dots = computed(() => "●".repeat(digits.value.length));
const ready = computed(() => digits.value.length >= PIN_MIN && !props.pending);
const firstKey = ref<HTMLButtonElement | null>(null);
onMounted(() => firstKey.value?.focus({ preventScroll: true }));

function tap(d: string): void {
  if (digits.value.length >= PIN_MAX) return;
  digits.value += d;
  emit("input");
}

function back(): void {
  digits.value = digits.value.slice(0, -1);
  emit("input");
}

function submit(): void {
  if (!ready.value) return;
  emit("submit", digits.value);
  digits.value = "";
  firstKey.value?.focus({ preventScroll: true });
}
</script>

<template>
  <div class="pinpad">
    <div
      class="pinpad-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="pinpad-title"
      @keydown.esc="emit('cancel')"
    >
      <p id="pinpad-title" class="pinpad-title">输入解锁 PIN</p>
      <p class="pinpad-dots">{{ dots || "…" }}</p>
      <p class="pinpad-notice" role="status">{{ notice }}</p>
      <div class="pinpad-keys">
        <button ref="firstKey" @click="tap('1')">1</button>
        <button v-for="d in ['2', '3', '4', '5', '6', '7', '8', '9']" :key="d" @click="tap(d)">
          {{ d }}
        </button>
        <button class="pinpad-fn" @click="back">⌫</button>
        <button @click="tap('0')">0</button>
        <!-- Hide an unusable key but keep its slot, as with the pager. -->
        <button class="pinpad-fn pinpad-ok" :class="{ 'pinpad-go': ready }" @click="submit">
          解锁
        </button>
      </div>
      <button class="pinpad-cancel" @click="emit('cancel')">取消</button>
    </div>
  </div>
</template>
