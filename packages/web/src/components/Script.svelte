<script lang="ts">
  import { emu } from '../lib/emu.svelte';

  let loop = $state(false);
  let name = $state('');
  let err = $state<string | null>(null);

  async function load(file: File | undefined) {
    err = null;
    if (!file) return;
    name = file.name;
    emu.playScript(await file.text(), loop);
  }
  const TEMPLATE = '# t = seconds of ECU time since Play; empty cell = leave the input unchanged\nt,terminal15,engine_rpm,coolant_temp_c,throttle_pct\n0,1,250,20,0\n1.5,,800,,\n6,,,,15\n8,,,,0\n10,,,90,\n';
  function template() {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([TEMPLATE], { type: 'text/csv' }));
    a.download = 'ms43-emu-script-template.csv';
    a.click();
  }
</script>

<div class="space-y-2 text-sm">
  <div class="flex flex-wrap items-center gap-2">
    <label class="cursor-pointer rounded bg-accent px-3 py-1 font-semibold text-on-accent">
      Play CSV…
      <input type="file" accept=".csv,text/csv,text/plain" class="sr-only" onchange={(e) => { void load(e.currentTarget.files?.[0]); e.currentTarget.value = ''; }} />
    </label>
    <label class="flex items-center gap-1 text-xs text-muted"><input type="checkbox" bind:checked={loop} class="accent-accent" />loop</label>
    {#if emu.script}
      <button class="rounded bg-elevated px-3 py-1 hover:text-accent" onclick={() => emu.stopScript()}>Stop script</button>
      <span class="text-xs tabular-nums text-accent">▶ {name} {emu.script.pos.toFixed(1)} / {emu.script.total.toFixed(1)} s</span>
    {/if}
    <span class="grow"></span>
    {#if emu.recording === null}
      <button class="rounded bg-elevated px-3 py-1 hover:text-accent" onclick={() => emu.record(true)} title="Record every input change (sliders, WebSocket, scripts) with its ECU time">● Record inputs</button>
    {:else}
      <button class="rounded bg-m-red px-3 py-1 font-semibold text-white" onclick={() => emu.record(false)}>■ Stop and save CSV</button>
      <span class="text-xs tabular-nums text-m-red">{emu.recording} changes</span>
    {/if}
  </div>
  <p class="text-xs text-faint">
    Scripted inputs: a CSV <code>t,&lt;signal&gt;,...</code> with time in ECU seconds; empty cells leave a signal as it is. Recording writes the same
    format, so a bench session can be replayed exactly.
    <button class="underline hover:text-foreground" onclick={template}>Download a template</button>
  </p>
  {#if err}<p class="text-xs text-m-red">{err}</p>{/if}
</div>
