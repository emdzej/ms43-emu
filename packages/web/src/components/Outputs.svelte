<script lang="ts">
  import { emu } from '../lib/emu.svelte';

  const others = $derived(emu.defs.filter((d) => d.dir === 'out' && d.kind !== 'bytes' && !/^(inj_|ign_|pin\.|crank_|cam_signal)/.test(d.id)));
  const lit = (id: string) => !!emu.snap[id];
</script>

<div class="space-y-3">
  <div class="flex flex-wrap gap-x-6 gap-y-2 text-sm">
    {#each [['inj', 'Injectors', 'bg-accent'], ['ign', 'Coils', 'bg-ign']] as const as [p, label, on] (p)}
      <div class="flex items-center gap-2">
        <span class="w-24 text-muted">{label}</span>
        {#each [1, 2, 3, 4, 5, 6] as c (c)}
          <span class="flex h-6 w-6 items-center justify-center rounded border border-rule text-xs {lit(`${p}_${c}`) ? on + ' text-on-accent' : 'bg-elevated text-faint'}">{c}</span>
        {/each}
      </div>
    {/each}
  </div>
  <div class="grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-3">
    {#each others as d (d.id)}
      <div class="flex justify-between gap-2 {d.bound ? '' : 'opacity-50'}" title="{d.desc ?? ''}{d.bound ? '' : ' · not driven in the emulator yet'}">
        <span class="truncate text-muted">{d.id}</span>
        <span class="tabular-nums">{d.kind === 'pwm' ? `${(emu.snap[d.id] ?? 0).toFixed(0)} %` : emu.snap[d.id] ? 'on' : 'off'}</span>
      </div>
    {/each}
  </div>
</div>
