import { computed, onMounted, shallowRef, watch } from "vue";

const storageKey = "mira-panel:today:recent-starts";
type RecentStarts = { validUntil: number | null; ids: string[] };

export function useRecentStarts(dayEnd: () => number | null) {
  const saved = shallowRef<RecentStarts | null>(null);
  const ids = computed(() =>
    saved.value && saved.value.validUntil === dayEnd() ? saved.value.ids : [],
  );

  watch(dayEnd, (end) => {
    if (end !== null && saved.value?.validUntil === null) saved.value = null;
  });

  onMounted(() => {
    // SSR and the first hydration pass both use the upstream manual order.
    try {
      const item = JSON.parse(localStorage.getItem(storageKey) ?? "null");
      if (
        typeof item?.validUntil === "number" &&
        Array.isArray(item.ids) &&
        item.ids.every((id: unknown) => typeof id === "string")
      )
        saved.value = item;
    } catch {
      // Storage is optional on a kiosk.
    }
  });

  function record(id: string, validUntil: number | null) {
    if (validUntil !== dayEnd()) return;
    saved.value = { validUntil, ids: [id, ...ids.value.filter((old) => old !== id)] };
    // Without a known workday boundary, keep this visit's order in memory only.
    if (validUntil === null) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify(saved.value));
    } catch {
      // The in-memory order still works for the current visit.
    }
  }
  return { ids, record };
}
