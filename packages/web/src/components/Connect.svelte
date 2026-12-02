<script lang="ts">
  import { emu } from '../lib/emu.svelte';

  let url = $state(localStorage.getItem('ms43-emu.link') ?? 'ws://localhost:9000');
  const busy = $derived(emu.link.state === 'connecting' || emu.link.state === 'open');

  function toggle() {
    if (busy) { emu.disconnect(); return; }
    localStorage.setItem('ms43-emu.link', url);
    emu.connect(url.trim());
  }
</script>

<div class="space-y-2 text-sm">
  <div class="flex flex-wrap items-center gap-2">
    <input bind:value={url} disabled={busy} onkeydown={(e) => e.key === 'Enter' && !busy && toggle()} class="min-w-0 grow rounded border border-divider bg-surface px-2 py-1 disabled:opacity-60" spellcheck="false" aria-label="WebSocket URL of the program to connect to" placeholder="ws://localhost:9000" />
    <button class="rounded px-3 py-1 font-semibold {busy ? 'bg-elevated hover:text-accent' : 'bg-accent text-on-accent'}" onclick={toggle}>{busy ? 'Disconnect' : 'Connect'}</button>
    <span class="text-xs {emu.link.state === 'open' ? 'text-accent' : 'text-faint'}">
      {emu.link.state === 'open' ? '● connected' : emu.link.state === 'connecting' ? 'connecting…' : emu.link.state === 'closed' ? '○ ' + (emu.link.note ?? 'closed') : '○ not connected'}
    </span>
  </div>
  <p class="text-xs text-faint">
    Streams this ECU to your own program over a WebSocket. Your program runs the <em>server</em> (e.g. <code>ws://localhost:9000</code>);
    this page connects to it, sends <code>hello</code> with every signal, and then obeys <code>set</code>, <code>subscribe</code>,
    <code>kline</code> and <code>control</code> messages: the same JSON protocol as <code>ms43-emu serve</code>. This page is https, so browsers
    only allow plain <code>ws://</code> to <code>localhost</code> (Safari may block even that); other hosts need <code>wss://</code>. See the README, "Connect from the browser".
  </p>
</div>
