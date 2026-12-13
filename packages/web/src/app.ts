import { createVaporSSRApp } from "vue";
import { createRouter, type RouterHistory } from "vue-router";
import { PANEL_PAGES } from "@mira-panel/shared";
import App from "./App.vue";
import { takeBootstrapKey, type Bootstrap } from "./panel";
import ClockDetail from "./components/clock/ClockDetail.vue";
import GlmDetail from "./components/glm/GlmDetail.vue";
import TodayDetail from "./components/TodayDetail.vue";

/** Neither the router nor the mutable bootstrap is shared between SSR requests. */
export function createPanelApp(history: RouterHistory, bootstrap: Bootstrap) {
  const router = createRouter({
    history,
    routes: [
      {
        path: PANEL_PAGES.clock.path,
        alias: ["/clock", "/index.html"],
        name: "clock",
        component: ClockDetail,
      },
      { path: PANEL_PAGES.today.path, name: "today", component: TodayDetail },
      { path: PANEL_PAGES.glm.path, name: "glm", component: GlmDetail },
    ],
  });
  const app = createVaporSSRApp(App);
  // Consume the seed once; do not leave a second copy of private detail on the
  // app after a lock.
  let seed: Bootstrap | undefined = bootstrap;
  app.provide(takeBootstrapKey, () => {
    if (!seed) throw new Error("Panel bootstrap already consumed");
    const value = seed;
    seed = undefined;
    return value;
  });
  app.use(router);
  return { app, router };
}
