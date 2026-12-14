import { createSSRApp } from "vue";
import { renderToString } from "vue/server-renderer";
import { createMemoryHistory } from "vue-router";
import { PANEL_PAGES, type PanelState, type TabId } from "@mira-panel/shared";
import App from "./App.vue";
import { installPanel } from "./app";

export async function render(
  tab: TabId,
  state: PanelState,
  locked: boolean,
  pinConfigured: boolean,
): Promise<string> {
  const app = createSSRApp(App);
  const router = installPanel(app, createMemoryHistory(), {
    tab,
    state,
    locked,
    pinConfigured,
  });
  await router.push(PANEL_PAGES[tab].path);
  await router.isReady();
  return renderToString(app);
}
