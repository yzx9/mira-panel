// Both the production and Vite middleware entries claim the panel paths on the
// HTTP server directly; leave other upgrades (notably Vite HMR) to their owner.
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { TLSSocket } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";

import type { BrowserTrust } from "./browserTrust.ts";
import type { Hub } from "./hub.ts";

interface UpgradeServer {
  on(
    event: "upgrade",
    listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
  ): unknown;
  listenerCount(event: "upgrade"): number;
}

const AUTH_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

function deny(socket: Duplex, status: "401 Unauthorized" | "403 Forbidden"): void {
  socket.once("error", () => socket.destroy());
  socket.once("finish", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function wirePanelSocket(
  server: UpgradeServer,
  hub: Pick<Hub, "attach">,
  trust: Pick<BrowserTrust, "deadline">,
  verifyControllerKey: (key: string) => Promise<boolean>,
  onConnect?: () => void,
): void {
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 16_384 });

  function attach(ws: WebSocket, expires: number | null): void {
    let timer: NodeJS.Timeout | undefined;
    function live(): boolean {
      if (ws.readyState !== WebSocket.OPEN) return false;
      if (expires === null || Date.now() < expires) return true;
      ws.close(4401, "Browser authorization expired");
      return false;
    }
    function armExpiry(): void {
      if (expires === null || !live()) return;
      // Node reduces overflowing delays to 1ms. Re-arm at the absolute deadline.
      timer = setTimeout(armExpiry, Math.min(expires - Date.now(), MAX_TIMEOUT_MS));
    }
    if (!live()) return;
    const conn = hub.attach((msg) => {
      if (live()) ws.send(JSON.stringify(msg));
    });
    ws.once("close", () => {
      clearTimeout(timer);
      conn.close();
    });
    onConnect?.();
    if (expires === null) {
      // The controller only needs the notifier feed, never arbitrary tab data.
      conn.message(JSON.stringify({ type: "subscribe", tab: "clock" }));
    } else {
      armExpiry();
      ws.on("message", (raw) => {
        if (live()) conn.message(raw.toString());
      });
    }
  }

  function authenticateController(ws: WebSocket): void {
    const reject = () => ws.close(1008, "Controller authentication required");
    const timer = setTimeout(reject, AUTH_TIMEOUT_MS);
    ws.once("close", () => clearTimeout(timer));
    ws.once("message", async (raw, binary) => {
      try {
        const frame = binary ? null : JSON.parse(raw.toString());
        if (
          frame?.type === "auth" &&
          typeof frame.key === "string" &&
          frame.key &&
          (await verifyControllerKey(frame.key))
        ) {
          clearTimeout(timer);
          attach(ws, null); // live() also fences a slow check after timeout/disconnect
          return;
        }
      } catch {
        // Malformed frame or unavailable key: no hub attachment, no diagnostics with secrets.
      }
      reject();
    });
  }

  server.on("upgrade", (req, socket, head) => {
    const path = req.url?.split("?", 1)[0];
    if (path !== "/ws" && path !== "/ws/controller") {
      if (server.listenerCount("upgrade") === 1) socket.destroy();
      return;
    }
    let expires: number | null = null;
    if (path === "/ws") {
      const { host, origin } = req.headers;
      // A TLS-terminating reverse proxy must preserve Host. A browser cannot
      // downgrade an HTTPS document to ws:, so its HTTPS Origin is valid on
      // that cleartext backend leg without trusting any forwarded headers.
      const tls = req.socket instanceof TLSSocket && req.socket.encrypted;
      if (!host || (origin !== `https://${host}` && (tls || origin !== `http://${host}`))) {
        return deny(socket, "403 Forbidden");
      }
      expires = trust.deadline(req.headers.cookie);
      if (expires === null || !Number.isFinite(expires) || expires <= Date.now()) {
        return deny(socket, "401 Unauthorized");
      }
    } else if (req.headers.origin !== undefined) {
      // This endpoint is only for the non-browser controller.
      return deny(socket, "403 Forbidden");
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => ws.terminate());
      if (path === "/ws/controller") authenticateController(ws);
      else attach(ws, expires);
    });
  });
}
