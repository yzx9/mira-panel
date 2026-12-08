// One socket follows the mounted shell across tabs. A matching hello is the
// ordered boundary between the old stream and the new subscription's replay.
import { onMounted, onScopeDispose, ref, shallowReactive, watch, type Ref } from "vue";
import {
  RECONNECT_MAX_MS,
  RECONNECT_MIN_MS,
  TOPICS_FOR_TAB,
  WATCHDOG_MS,
  type ClientMsg,
  type PanelState,
  type ServerMsg,
  type TabId,
  type TopicId,
} from "@mira-panel/shared";
import { usePanelCache } from "./panelCache.ts";

export function usePanelState(
  initial: PanelState,
  tab: Readonly<Ref<TabId>>,
  locked: Ref<boolean>,
) {
  const hidden = ref(false);
  const { state, hasTopic, apply, purge } = usePanelCache(initial, tab, locked, hidden);
  const effectiveTab = (): TabId => (locked.value ? "clock" : tab.value);
  let desired = effectiveTab();
  // The initial document is itself an authoritative replay. This exception
  // lasts only until the first navigation, disconnect, or lock transition.
  const current = shallowReactive(new Set(TOPICS_FOR_TAB[desired].filter(hasTopic)));
  const currentTopic = (topic: TopicId): boolean => hasTopic(topic) && current.has(topic);
  const connected = ref(false);
  const lockConfirmed = ref(false);
  const connectionNotice = ref<string | null>(null);
  const refreshNotice = ref<string | null>(null);

  let socket: WebSocket | undefined;
  let subscriptionId = 0;
  let receivedHello = false;
  let nextRequestId = 0;
  let pendingManual: number | undefined;
  let attempts = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  let lastMessageAt = 0;
  let disposed = false;
  let reloading = false;
  let checkingTrust = false;

  function invalidate(): void {
    receivedHello = false;
    clearReadiness();
  }

  function clearReadiness(): void {
    current.clear();
    pendingManual = undefined;
    refreshNotice.value = null;
  }

  function send(msg: ClientMsg): void {
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
  }

  function subscribe(): void {
    if (!connected.value || reloading) return;
    send({
      type: "subscribe",
      tab: desired,
      subscriptionId: ++subscriptionId,
      vw: window.innerWidth,
      vh: window.innerHeight,
      dpr: window.devicePixelRatio || 1,
    });
  }

  watch(
    [locked, tab],
    ([level, route], [oldLevel, oldRoute]) => {
      const target = effectiveTab();
      if (level === oldLevel && target === desired) return;
      if (level !== oldLevel) {
        if (level) purge();
        if (target === desired && receivedHello) {
          // An acknowledged clock stream has no private topics. Keep its
          // timer live across lock edges; the return trip selects its own tab.
          clearReadiness();
          return;
        }
        lockConfirmed.value = false;
        hidden.value = true;
      } else if (
        route !== oldRoute &&
        (!lockConfirmed.value || !socket || socket.readyState !== WebSocket.OPEN)
      ) {
        // A disconnected active page may keep its stale snapshot. Navigating
        // elsewhere must not newly disclose cached details on an unknown lease.
        hidden.value = true;
      }
      desired = target;
      invalidate();
      subscribe();
    },
    { flush: "sync" },
  );

  function activeStale(): boolean {
    const s = state.value;
    return (
      s.glm.stale ||
      s.codex.stale ||
      s.today.stale ||
      (desired === "today" && (s.tracker.stale || !!s.todayStats?.stale)) ||
      (desired === "glm" && (s.glm.usageHealth.stale || s.deepseek.stale || s.tavily.stale))
    );
  }

  function onMessage(raw: MessageEvent): void {
    lastMessageAt = Date.now();
    let msg: ServerMsg;
    try {
      msg = JSON.parse(String(raw.data)) as ServerMsg;
    } catch {
      return;
    }
    switch (msg?.type) {
      case "hello":
        // A deploy or a lock is never made irrelevant by a later tab click.
        // Conversely an obsolete *unlock* must not disclose private data.
        if (msg.build && msg.build !== state.value.build) reloading = true;
        if (msg.locked) locked.value = true;
        if (reloading) {
          hidden.value = true;
          invalidate();
          location.reload();
          return;
        }
        if (msg.subscriptionId !== subscriptionId) return;
        locked.value = msg.locked;
        // A lock transition may have synchronously requested another tab.
        if (msg.subscriptionId !== subscriptionId) return;
        receivedHello = true;
        lockConfirmed.value = true;
        hidden.value = false;
        connectionNotice.value = null;
        break;
      case "locked":
        locked.value = msg.locked;
        break;
      case "update":
        if (!receivedHello || !TOPICS_FOR_TAB[desired].includes(msg.topic)) return;
        apply(msg);
        if (!locked.value) current.add(msg.topic);
        break;
      case "ack":
        if (receivedHello && pendingManual !== undefined && msg.requestId === pendingManual) {
          pendingManual = undefined;
          refreshNotice.value = activeStale() ? "⚠ 部分数据过期" : "已检查数据";
        }
        break;
      case "ping":
        break;
    }
  }

  function reloadForAdmission(): void {
    reloading = true;
    hidden.value = true;
    invalidate();
    purge();
    location.reload(); // let the HTTP admission gate own the destination
  }

  async function reconnect(): Promise<void> {
    if (disposed || reloading || socket || checkingTrust) return;
    checkingTrust = true;
    try {
      // A browser conceals failed WS upgrade statuses (1006). Only a positive
      // denial should navigate the offline clock away from its mounted page.
      const status = await fetch("/api/browser/status", {
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(5_000),
      });
      if (disposed || reloading) return;
      if (status.status === 401) return reloadForAdmission();
      if (status.status === 204) return connect();
    } catch {
      // Unreachable or restarted server: preserve the clock and retry.
    } finally {
      checkingTrust = false;
    }
    scheduleReconnect();
  }

  function scheduleReconnect(): void {
    if (disposed || reloading || retryTimer) return;
    const delay = Math.min(RECONNECT_MIN_MS * 2 ** attempts++, RECONNECT_MAX_MS);
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      void reconnect();
    }, delay);
  }

  function connect(): void {
    if (disposed || reloading || socket) return;
    const ws = new WebSocket(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    );
    socket = ws;
    lastMessageAt = Date.now();
    const live = () => !disposed && !reloading && socket === ws;
    ws.onopen = () => {
      if (!live()) return;
      connected.value = true;
      attempts = 0;
      subscribe();
    };
    ws.onmessage = (event) => {
      if (live()) onMessage(event);
    };
    ws.onclose = (event) => {
      if (!live()) return;
      socket = undefined;
      connected.value = false;
      lockConfirmed.value = false;
      if (event.code === 4401) return reloadForAdmission();
      invalidate();
      connectionNotice.value = "⚠ 连接断开";
      scheduleReconnect();
    };
    ws.onerror = () => {
      if (live()) ws.close();
    };
  }

  function refresh(manual: boolean): void {
    if (
      !connected.value ||
      !socket ||
      socket.readyState !== WebSocket.OPEN ||
      locked.value ||
      reloading
    )
      return;
    const requestId = ++nextRequestId;
    if (manual) {
      pendingManual = requestId;
      refreshNotice.value = null;
    }
    send({ type: "refresh", requestId });
  }

  function retryNow(): void {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    void reconnect();
  }

  function refreshData(): void {
    if (locked.value || reloading) return;
    if (!socket) return retryNow();
    if (socket.readyState !== WebSocket.OPEN) return;
    // Recovery replays the current tab; don't queue an offline refresh.
    if (!receivedHello) return subscribe();
    refresh(true);
  }
  onMounted(() => {
    connect();
    watchdog = setInterval(() => {
      if (socket && Date.now() - lastMessageAt > WATCHDOG_MS) socket.close();
    }, 15_000);
    window.addEventListener("online", retryNow);
  });
  onScopeDispose(() => {
    disposed = true;
    clearInterval(watchdog);
    clearTimeout(retryTimer);
    if (typeof window !== "undefined") window.removeEventListener("online", retryNow);
    socket?.close();
  });
  return {
    state,
    hasTopic,
    currentTopic,
    connected,
    lockConfirmed,
    connectionNotice,
    refreshNotice,
    refresh,
    refreshData,
  };
}
