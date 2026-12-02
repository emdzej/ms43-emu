import type { SignalDef } from '@ms43-emu/core';

export type ToWorker =
  | { t: 'load'; image: ArrayBuffer; calibration?: ArrayBuffer; patch: boolean }
  | { t: 'calibration'; data: ArrayBuffer; reset: boolean }
  | { t: 'set'; id: string; value: number }
  | { t: 'release'; id: string }
  | { t: 'start' }
  | { t: 'kline'; data: Uint8Array }
  | { t: 'pause'; paused: boolean }
  | { t: 'speed'; speed: number }
  | { t: 'reset' }
  | { t: 'script'; csv: string; loop: boolean }
  | { t: 'scriptStop' }
  | { t: 'record'; on: boolean }
  | { t: 'connect'; url: string }
  | { t: 'disconnect' };

export interface OutEvent { t: number; id: string; v: number }

export type FromWorker =
  | { t: 'ready'; defs: SignalDef[]; patchApplied: string | null }
  | { t: 'frame'; vt: number; ratio: number; snap: Record<string, number>; events: OutEvent[]; script: { pos: number; total: number } | null; recording: number | null }
  | { t: 'kline'; data: Uint8Array }
  | { t: 'calibration'; reset: boolean }
  | { t: 'recorded'; csv: string; rows: number }
  | { t: 'link'; state: 'connecting' | 'open' | 'closed'; url: string; note?: string }
  | { t: 'error'; message: string };
