import type { TabId } from "./types.ts";

export const PANEL_PAGES = {
  clock: { path: "/", label: "时钟" },
  today: { path: "/today", label: "今天" },
  glm: { path: "/glm", label: "LLM 用量" },
} as const satisfies Record<TabId, { path: string; label: string }>;

export function tabTitle(tab: TabId): string {
  return `Mira Monitor · ${PANEL_PAGES[tab].label}`;
}
