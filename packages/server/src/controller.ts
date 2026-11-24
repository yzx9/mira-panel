import { createNotifier } from "../../companion/src/notifier.ts";
import { watchScreen } from "../../companion/src/watcher.ts";
import { payloadFor, type Hub } from "./hub.ts";
import type { LockModule } from "./lock.ts";
import type { FocusController } from "./focus.ts";
import { panelSecret } from "./secrets.ts";

type Services = { hub: Pick<Hub, "peek">; focus: Pick<FocusController, "leave"> };

/** Prepare before createApp: its boot-time returned() check must never see a
 *  controller grant restored from disk before a fresh local observation. */
export async function prepareLocalController(
  lock: Pick<LockModule, "observePresence" | "presenceGeneration" | "isLocked" | "onChange">,
  {
    platform = process.platform,
    config = panelSecret,
    watch = watchScreen,
    notifier = createNotifier,
  } = {},
) {
  if (platform !== "darwin" || (await config("PANEL_LOCAL_CONTROLLER")) === "0") return null;
  await lock.observePresence({ kind: "snapshot", state: "unknown" });
  const helper = (await config("PANEL_SCREEN_HELPER")) || undefined;
  const notifications = (await config("PANEL_NOTIFICATIONS")) !== "0";

  // Start GUI processes only once we own the listening socket. A second
  // `npm start` that fails to bind must not become another screen reporter.
  return ({ hub, focus }: Services) => {
    const alerts = notifications ? notifier() : null;
    alerts?.sync(lock.isLocked());
    const unsubscribe =
      alerts &&
      lock.onChange((locked) => {
        const quota = hub.peek("glm-quota");
        const today = hub.peek("today");
        alerts.transition(locked, {
          fiveHourPct: (quota && payloadFor("glm:rail", quota).fiveHour?.pct) ?? null,
          todayCount: (today && payloadFor("today:counts", today).count) ?? null,
        });
      });
    const watcher = watch((observation) => {
      void lock
        .observePresence({ ...observation, generation: lock.presenceGeneration() }, () =>
          focus.leave(),
        )
        .catch(() => process.stderr.write("[controller] failed to apply screen observation\n"));
    }, helper);
    let lastRequest = -Infinity;
    return {
      // A Pi returning to the LAN need not cause a network-path change on
      // the Mac. Collapse a burst of connections into one fresh OS query.
      sample() {
        const now = performance.now();
        if (now - lastRequest < 1_000) return;
        lastRequest = now;
        watcher.sample();
      },
      stop() {
        watcher.stop();
        unsubscribe?.();
      },
    };
  };
}
