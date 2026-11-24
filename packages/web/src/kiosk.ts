import type { TabId } from "@mira-panel/shared";
import { CHANNEL, envelope, readSignal, type Signal } from "../../kiosk/protocol.ts";

const LAST_TAB = "mira-panel-kiosk-tab";
// This is a preference, never an authority. Even SSR-unlocked boots must wait
// for the first matching hello before restoring it. A forced clock is not a pick.
export function kioskTabs(storage: () => Pick<Storage, "getItem" | "setItem">) {
  let restore = true;
  return {
    locked() {
      restore = true;
    },
    confirmed(tab: TabId): TabId | undefined {
      try {
        if (restore) {
          restore = false;
          const saved = storage().getItem(LAST_TAB);
          if ((saved === "today" || saved === "glm" || saved === "clock") && saved !== tab)
            return saved;
        }
        storage().setItem(LAST_TAB, tab);
      } catch {
        /* Storage is optional. */
      }
    },
  };
}

export function kioskChild() {
  if (typeof window === "undefined" || window.parent === window) return;
  const prefix = `${CHANNEL}:`;
  if (!window.name.startsWith(prefix)) return;
  const id = Number(window.name.slice(prefix.length));
  if (!(Number.isSafeInteger(id) && id > 0)) return;
  try {
    if (window.parent.location.pathname !== "/kiosk/") return;
  } catch {
    return;
  } // Never opt in from a cross-origin embed.
  const send = (signal: Signal) => window.parent.postMessage(envelope(id, signal), location.origin);
  let ready = false;
  return {
    tabs: kioskTabs(() => localStorage),
    listen(connect: () => void) {
      const onMessage = (e: MessageEvent) => {
        if (readSignal(e, window.parent, location.origin, id) === "connect") connect();
      };
      const onHide = () => send("reload");
      window.addEventListener("message", onMessage);
      window.addEventListener("pagehide", onHide);
      return () => {
        window.removeEventListener("message", onMessage);
        window.removeEventListener("pagehide", onHide);
      };
    },
    ready() {
      ready =
        getComputedStyle(document.documentElement).getPropertyValue("--mira-panel-css").trim() ===
        "ready";
      send(ready ? "ready" : "reload");
    },
    pending() {
      if (ready) send("pending");
      ready = false;
    },
    heartbeat() {
      if (ready) send("ready");
    },
    offline() {
      ready = false;
      send("offline");
    },
    reload() {
      ready = false;
      send("reload");
    },
  };
}
export type KioskChild = ReturnType<typeof kioskChild>;
