// Only lifecycle signals cross this boundary. Never post bootstrap data, a URL,
// a lock level, a tab, credentials, or a write request to the local shell.
export const CHANNEL = "mira-panel-kiosk-v1";
export type Signal = "ready" | "pending" | "offline" | "reload" | "connect";
export function envelope(id: number, signal: Signal) {
  return { channel: CHANNEL, id, signal };
}
export function readSignal(
  event: MessageEvent,
  peer: Window | null,
  origin: string,
  id: number,
): Signal | undefined {
  if (!peer || event.source !== peer || event.origin !== origin) return;
  const data = event.data;
  if (data?.channel !== CHANNEL || data.id !== id) return;
  switch (data.signal) {
    case "ready":
    case "pending":
    case "offline":
    case "reload":
    case "connect":
      return data.signal;
  }
}
