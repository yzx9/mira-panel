// Production entry: boot-time build id, the built web bundle (shell + SSR
// render), static assets, the /ws socket, then listen. Run `npm run build`
// first — without a web bundle the API still works and pages answer 503.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { serve } from "@hono/node-server";

import { createApp, type RenderPage } from "./app.ts";
import { openBrowserTrust } from "./browserTrust.ts";
import { prepareLocalController } from "./controller.ts";
import { computeBuildId } from "./buildId.ts";
import { createPanelServices } from "./hub.ts";
import { createLock, defaultLeasesFile } from "./lock.ts";
import { assemble, assertMarkers, tabTitle } from "./template.ts";
import { lastViewport } from "./viewport.ts";
import { wirePanelSocket } from "./ws.ts";

const REPO_ROOT = join(import.meta.dirname, "../../..");
const PUBLIC_DIR = join(import.meta.dirname, "../public");
const WEB_CLIENT_DIR = join(REPO_ROOT, "packages/web/dist/client");
const SHELL_PATH = join(WEB_CLIENT_DIR, "index.html");
// Dynamic-import specifier goes through a variable on purpose: neither tsc nor
// any build step should require packages/web/dist to exist at check time.
const SSR_PATH = join(REPO_ROOT, "packages/web/dist/server/entry-server.js");

const HOST = process.env.HOST ?? "0.0.0.0";
const PORT = Number(process.env.PORT ?? 15932);

const build = await computeBuildId();

// Wire the built web bundle. The client build's index.html IS the prod shell —
// vite already inlined the hashed <script>/<link> tags into it — and the SSR
// build exports render(tab, state) -> html.
let renderPage: RenderPage | undefined;
const staticRoots = [PUBLIC_DIR];
try {
  const shell = await readFile(SHELL_PATH, "utf8");
  assertMarkers(shell);
  const ssrUrl = pathToFileURL(SSR_PATH).href;
  const { render } = (await import(ssrUrl)) as { render: RenderPage };
  renderPage = async (tab, state, locked, pinConfigured) =>
    assemble(shell, {
      title: tabTitle(tab),
      appHtml: await render(tab, state, locked, pinConfigured),
      bootstrap: { tab, state, locked, pinConfigured },
    });
  staticRoots.push(WEB_CLIENT_DIR);
  process.stdout.write(`[mira-panel] web bundle loaded (build ${build})\n`);
} catch (err) {
  process.stderr.write(
    `[mira-panel] no web bundle (${(err as Error).message}); pages will 503 until \`npm run build\`\n`,
  );
}

// The lock is shared by the app (routes, SSR) and the hub (cadence,
// transition broadcast) — one instance, one source of truth.
const lock = await createLock({ file: defaultLeasesFile() });
const startController = await prepareLocalController(lock);
const { hub, focus } = await createPanelServices(build, lock);
const trust = await openBrowserTrust();
const app = createApp({
  trust,
  build,
  hub,
  focus,
  lock,
  renderPage,
  staticRoots,
  clientInfo: lastViewport,
});

const server = serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
  const controller = startController?.({ hub, focus });
  if (controller) server.once("close", controller.stop);
  wirePanelSocket(server, hub, trust, lock.verifyControllerKey, controller?.sample);
  process.stdout.write(`[mira-panel] panel on http://${HOST}:${PORT}/ (build ${build})\n`);
});
