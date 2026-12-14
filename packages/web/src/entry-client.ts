import { createVaporSSRApp } from "vue";
import { createWebHistory } from "vue-router";
import { RouterView } from "vue-router/experimental/vapor";
import App from "./App.vue";
import { installPanel } from "./app";
import type { Bootstrap } from "./panel";

async function hydrate() {
  const script = document.getElementById("panel-state");
  const bootstrap = JSON.parse(script?.textContent || "null") as Bootstrap | null;
  if (!bootstrap?.state) throw new Error("#panel-state bootstrap JSON missing");
  script?.remove();
  const app = createVaporSSRApp(App);
  const router = installPanel(app, createWebHistory(), bootstrap);
  // The server registers the standard RouterView under the same name.
  app.component("RouterView", RouterView);
  await router.isReady();
  app.mount("#app");
}

void hydrate();
