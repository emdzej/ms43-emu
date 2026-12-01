import type { SignalDef } from "./signals.js";

/**
 * WebSocket protocol v1 (JSON text frames). Same for the Node server and the
 * browser. Times are virtual microseconds since ECU reset.
 */
export const PROTOCOL_VERSION = 1;

export type ServerMessage =
  | { type: "hello"; version: number; signals: SignalDef[]; values: Record<string, number>; t: number; running: boolean }
  /** Coalesced latest values (default delivery mode). */
  | { type: "update"; t: number; values: Record<string, number> }
  /** Every change with its own timestamp (events:true subscriptions, for scopes). */
  | { type: "events"; events: { t: number; id: string; value: number }[] }
  | { type: "kline"; data: string } // hex
  | { type: "error"; message: string }
  | { type: "ack"; id?: number };

export type ClientMessage =
  | { type: "set"; id: string; value: number; reqId?: number }
  | { type: "release"; id: string }
  /** ids: list or "*"; events: deliver every change instead of coalescing. */
  | { type: "subscribe"; ids: string[] | "*"; events?: boolean; minIntervalMs?: number }
  | { type: "unsubscribe" }
  | { type: "kline"; data: string } // hex bytes toward the ECU
  | { type: "control"; cmd: "pause" | "resume" | "reset" };

export const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
export const fromHex = (s: string) => {
  if (!/^([0-9a-fA-F]{2})*$/.test(s)) throw new Error("bad hex");
  return Uint8Array.from(s.match(/../g) ?? [], (h) => parseInt(h, 16));
};
