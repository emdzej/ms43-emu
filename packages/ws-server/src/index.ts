import { WebSocketServer, type WebSocket } from "ws";
import { HubSession, type MachineControl, type SignalHub } from "@ms43-emu/core";

export type { MachineControl };

export interface ServeOptions {
  port: number;
  host?: string;
  /** Default flush interval for coalesced updates. */
  flushMs?: number;
  /** Signal id used for the K-line streams. */
  klineRx?: string;
  klineTx?: string;
}

/**
 * Expose a SignalHub (and the K-line byte streams) over WebSocket.
 * Binds to 127.0.0.1 by default: the ECU emulator has no authentication.
 */
export async function serveHub(hub: SignalHub, ctl: MachineControl, opts: ServeOptions) {
  const wss = new WebSocketServer({ port: opts.port, host: opts.host ?? "127.0.0.1" });
  const sessions = new Set<{ session: HubSession; ws: WebSocket }>();
  const timer = setInterval(() => { const n = Date.now(); for (const s of sessions) s.session.flush(n); }, Math.min(opts.flushMs ?? 20, 20));

  wss.on("connection", (ws) => {
    const session = new HubSession(
      hub, ctl,
      (m) => { if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m)); },
      { flushMs: opts.flushMs, klineRx: opts.klineRx, klineTx: opts.klineTx },
    );
    const entry = { session, ws };
    sessions.add(entry);
    ws.on("close", () => { session.close(); sessions.delete(entry); });
    ws.on("message", (raw) => session.handle(raw.toString()));
  });

  await new Promise<void>((res) => wss.once("listening", () => res()));
  return {
    wss,
    port: () => (wss.address() as { port: number }).port,
    close: () =>
      new Promise<void>((res) => {
        clearInterval(timer);
        for (const s of sessions) { s.session.close(); s.ws.terminate(); }
        wss.close(() => res());
      }),
  };
}
