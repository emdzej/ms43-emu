<script lang="ts">
  import { emu } from '../lib/emu.svelte';
  import { decode } from '../lib/ds2';

  const PRESETS: [string, string][] = [
    ['IDENT', '12 04 00'],
    ['Fault count', '12 05 04 00'],
    ['Read faults', '12 05 04 01'],
    ['Clear faults', '12 04 05'],
  ];
  let text = $state('12 04 00');
  let err = $state<string | null>(null);

  /** DS2 frame: address, length (including checksum), data, XOR checksum. */
  function send(src = text) {
    err = null;
    const b = src.trim().split(/[\s,]+/).filter(Boolean).map((x) => parseInt(x, 16));
    if (!b.length || b.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) { err = 'Hex bytes, e.g. 12 04 00'; return; }
    b.push(b.reduce((a, c) => a ^ c, 0));
    emu.kline(b);
  }
  /** Each reply is decoded against the most recent request sent before it. */
  const rows = $derived.by(() => {
    let req = '';
    return emu.klineLog.map((l) => {
      if (l.dir === 'tx') { req = l.hex; return { ...l, dec: null }; }
      return { ...l, dec: req ? decode(req, l.hex) : null };
    });
  });
  let box = $state<HTMLElement>();
  $effect(() => { emu.klineLog; if (box) box.scrollTop = box.scrollHeight; });
</script>

<div class="space-y-2 text-sm">
  <div class="flex flex-wrap items-center gap-2">
    {#each PRESETS as [label, frame] (label)}
      <button class="rounded bg-elevated px-2 py-1 text-xs hover:text-accent" onclick={() => { text = frame; send(frame); }}>{label}</button>
    {/each}
    <input bind:value={text} onkeydown={(e) => e.key === 'Enter' && send()} class="min-w-0 grow rounded border border-divider bg-surface px-2 py-1" spellcheck="false" aria-label="DS2 frame without checksum" />
    <button class="rounded bg-accent px-3 py-1 font-semibold text-on-accent" onclick={() => send()}>Send</button>
  </div>
  <p class="text-xs text-faint">DS2 frame without the checksum (XOR is appended). Replies to IDENT, fault count and fault entries are decoded below each reply.</p>
  {#if err}<p class="text-xs text-m-red">{err}</p>{/if}
  <div bind:this={box} class="h-72 overflow-auto rounded border border-divider bg-surface p-2 text-xs">
    {#each rows as l, i (i)}
      <div class={l.dir === 'tx' ? 'text-accent' : 'text-muted'}>{l.dir === 'tx' ? '→' : '←'} {l.hex}</div>
      {#if l.dec}
        <div class="mb-2 ml-4 mt-1 rounded border-l-2 border-accent bg-elevated px-2 py-1 text-foreground">
          <div class="font-semibold">{l.dec.title}</div>
          {#if l.dec.error}<div class="text-m-red">{l.dec.error}</div>{/if}
          {#each l.dec.lines as d}
            <div class="whitespace-pre-wrap"><span class="text-muted">{d.label}</span> {d.value}</div>
          {/each}
        </div>
      {/if}
    {:else}
      <span class="text-faint">No traffic yet.</span>
    {/each}
  </div>
</div>
