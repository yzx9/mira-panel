import { createWebHistory } from "vue-router";
import { createPanelApp, type Bootstrap } from "./app";

async function hydrate() {
  const script = document.getElementById("panel-state");
  const bootstrap = JSON.parse(script?.textContent || "null") as Bootstrap | null;
  if (!bootstrap?.state) throw new Error("#panel-state bootstrap JSON missing");
  script?.remove();
  const { app, router } = createPanelApp(createWebHistory(), bootstrap);
  await router.isReady();
  app.mount("#app");
}

void hydrate();
