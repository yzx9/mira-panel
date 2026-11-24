// Hydrate the SSR timestamp exactly, then switch to the device's wall clock.
import { onScopeDispose, onMounted, ref } from "vue";
import { startMinuteClock } from "@mira-panel/shared";

export function useClock(startsAt: number) {
  const clockNow = ref(startsAt);
  let stop: (() => void) | undefined;
  onMounted(() => {
    stop = startMinuteClock((now) => {
      clockNow.value = now;
    });
  });
  onScopeDispose(() => stop?.());
  return { clockNow };
}
