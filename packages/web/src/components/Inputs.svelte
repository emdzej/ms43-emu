<script lang="ts">
  import { emu } from '../lib/emu.svelte';
  import type { SignalDef } from '@ms43-emu/core';

  const GROUPS: [string, string[]][] = [
    ['Engine', ['engine_rpm', 'cam_phase_deg', 'vehicle_speed_kmh']],
    ['Driver', ['throttle_pct', 'pedal_pct', 'brake_switch', 'brake_test_switch', 'clutch_switch', 'ac_request']],
    ['Supply', ['battery_v', 'terminal15']],
    ['Air and temperature', ['coolant_temp_c', 'intake_temp_c', 'ambient_pressure_kpa', 'airflow_kgh']],
    ['Lambda and knock', ['lambda_pre_b1_v', 'lambda_pre_b2_v', 'lambda_post_b1_v', 'lambda_post_b2_v', 'knock_a_v', 'knock_b_v']],
  ];
  const byId = $derived(new Map(emu.defs.map((d) => [d.id, d])));
  const groups = $derived.by(() => {
    const seen = new Set<string>();
    const g = GROUPS.map(([name, ids]) => {
      const defs = ids.map((i) => byId.get(i)).filter((d): d is SignalDef => !!d);
      defs.forEach((d) => seen.add(d.id));
      return { name, defs };
    });
    const rest = emu.defs.filter((d) => d.dir === 'in' && d.kind !== 'bytes' && !seen.has(d.id));
    return rest.length ? [...g, { name: 'Other', defs: rest }] : g;
  });
  const step = (d: SignalDef) => ((d.max ?? 1) - (d.min ?? 0) > 200 ? 1 : (d.max ?? 1) - (d.min ?? 0) > 20 ? 0.5 : 0.01);
  const fmt = (d: SignalDef, v: number) => `${Number.isInteger(v) ? v : v.toFixed(2)}${d.unit ? ' ' + d.unit : ''}`;
</script>

<div class="space-y-4">
  <p class="text-xs text-faint">
    Dimmed inputs are not wired into the emulator yet: no firmware pin or ADC channel is mapped to them, so changing them does nothing.
    Pins and meanings: <a href="https://ms43-wiki.bimmerz.app" target="_blank" rel="noopener noreferrer" class="underline hover:text-foreground">MS43 wiki</a>.
  </p>
  {#each groups as g (g.name)}
    <section>
      <h3 class="mb-1 text-xs uppercase tracking-wider text-faint">{g.name}</h3>
      <div class="space-y-1">
        {#each g.defs as d (d.id)}
          {@const v = emu.snap[d.id] ?? d.initial ?? 0}
          <div class="flex items-center gap-2 text-sm {d.bound ? '' : 'opacity-50'}" title="{d.desc ?? ''}{d.pin ? ' · ' + d.pin : ''}{d.bound ? '' : ' · not wired in the emulator yet'}">
            <span class="w-44 shrink-0 truncate text-muted">{d.id}</span>
            {#if d.kind === 'digital'}
              <label class="flex items-center gap-2">
                <input type="checkbox" checked={!!v} onchange={(e) => emu.set(d.id, e.currentTarget.checked ? 1 : 0)} class="accent-accent" />
                <span class="text-xs text-faint">{v ? 'on' : 'off'}</span>
              </label>
            {:else}
              <input type="range" min={d.min ?? 0} max={d.max ?? 100} step={step(d)} value={v} oninput={(e) => emu.set(d.id, Number(e.currentTarget.value))} class="min-w-0 grow accent-accent" />
              <span class="w-24 shrink-0 text-right tabular-nums">{fmt(d, v)}</span>
            {/if}
            <button class="w-4 text-faint transition hover:text-foreground {emu.overridden[d.id] ? '' : 'invisible'}" title="Back to the plant model's value" onclick={() => emu.release(d.id)}>↺</button>
          </div>
        {/each}
      </div>
    </section>
  {/each}
</div>
