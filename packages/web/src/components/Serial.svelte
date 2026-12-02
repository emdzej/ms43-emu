<script lang="ts">
  import { emu } from '../lib/emu.svelte';

  // Web Serial is Chromium-only and not in the default DOM typings.
  interface SerialPortLike {
    open(o: { baudRate: number; dataBits: number; stopBits: number; parity: string }): Promise<void>;
    close(): Promise<void>;
    readable: ReadableStream<Uint8Array> | null;
    writable: WritableStream<Uint8Array> | null;
  }
  const serial = (navigator as unknown as { serial?: { requestPort(): Promise<SerialPortLike> } }).serial;

  let baud = $state(9600);
  let echo = $state(false);
  let st = $state<'off' | 'open'>('off');
  let note = $state('');
  let rxCount = $state(0);
  let txCount = $state(0);
  let port: SerialPortLike | null = null;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let writer: WritableStreamDefaultWriter<Uint8Array> | null = null;

  async function connect() {
    note = '';
    try {
      port = await serial!.requestPort();
      await port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'even' }); // DS2 is 8E1
      writer = port.writable!.getWriter();
      reader = port.readable!.getReader();
      st = 'open'; rxCount = txCount = 0;
      emu.onEcuBytes = (d) => { txCount += d.length; void writer?.write(d); };
      void pump(reader);
    } catch (e) {
      note = (e as Error).message;
      await close();
    }
  }

  /** Bytes from the tester go to the ECU's K-line input. */
  async function pump(r: ReadableStreamDefaultReader<Uint8Array>) {
    try {
      for (;;) {
        const { value, done } = await r.read();
        if (done) break;
        if (value?.length) {
          rxCount += value.length;
          if (echo) void writer?.write(value);
          emu.kline(Array.from(value), false);
        }
      }
    } catch (e) { note = (e as Error).message; }
    await close();
  }

  async function close() {
    emu.onEcuBytes = null;
    try { await reader?.cancel(); } catch {}
    try { reader?.releaseLock(); } catch {}
    try { writer?.releaseLock(); } catch {}
    try { await port?.close(); } catch {}
    reader = writer = port = null;
    st = 'off';
  }
</script>

<div class="space-y-2 text-sm">
  {#if !serial}
    <p class="text-xs text-faint">Web Serial is not available in this browser (use Chrome or Edge on desktop).</p>
  {:else}
    <div class="flex flex-wrap items-center gap-2">
      <button class="rounded px-3 py-1 font-semibold {st === 'open' ? 'bg-elevated hover:text-accent' : 'bg-accent text-on-accent'}" onclick={() => (st === 'open' ? void close() : void connect())}>{st === 'open' ? 'Close port' : 'Open serial port…'}</button>
      <label class="flex items-center gap-1 text-xs text-muted">baud
        <select class="rounded border border-divider bg-surface px-1 py-0.5" bind:value={baud} disabled={st === 'open'}>
          <option value={9600}>9600</option><option value={19200}>19200</option><option value={38400}>38400</option>
        </select>
      </label>
      <label class="flex items-center gap-1 text-xs text-muted" title="A real K-line is a single wire: the tester hears its own bytes. Enable if your adapter does not echo."><input type="checkbox" bind:checked={echo} class="accent-accent" />echo requests back</label>
      <span class="text-xs {st === 'open' ? 'text-accent' : 'text-faint'}">{st === 'open' ? `● open · ${rxCount} B from tester · ${txCount} B to tester` : note ? '○ ' + note : '○ closed'}</span>
    </div>
  {/if}
  <p class="text-xs text-faint">
    Lets a real DS2 tool talk to the emulated ECU through a USB serial / K-line adapter (9600 baud, 8E1): bytes from the adapter go to the ECU's K-line,
    the ECU's replies are written back. Frames are passed through untouched (include your own checksum), and show up in the K-line console.
  </p>
</div>
