import { renderToString } from "vue/server-renderer";
import { createMemoryHistory } from "vue-router";
import { PANEL_PAGES, type PanelState, type TabId } from "@mira-panel/shared";
import { createPanelApp } from "./app";

export async function render(
  tab: TabId,
  state: PanelState,
  locked: boolean,
  pinConfigured: boolean,
): Promise<string> {
  const { app, router } = createPanelApp(createMemoryHistory(), {
    tab,
    state,
    locked,
    pinConfigured,
  });
  await router.push(PANEL_PAGES[tab].path);
  await router.isReady();
  return renderToString(app);
}
