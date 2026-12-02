<script lang="ts">
  import { emu } from '../lib/emu.svelte';
  import { theme } from '../lib/theme.svelte';

  interface Row { id: string; label: string; color: string; h: number; angle?: boolean }
  /** Sensors first (crank, cam, rotation), then injectors and coils in cylinder order. */
  const ROWS: Row[] = [
    { id: 'crank_signal', label: 'CRANK', color: 'muted', h: 18 },
    { id: 'cam_signal', label: 'CAM', color: 'muted', h: 18 },
    { id: 'crank_angle_deg', label: 'ANGLE', color: 'muted', h: 40, angle: true },
    ...[1, 2, 3, 4, 5, 6].map((c) => ({ id: `inj_${c}`, label: `INJ ${c}`, color: 'accent', h: 18 })),
    ...[1, 2, 3, 4, 5, 6].map((c) => ({ id: `ign_${c}`, label: `IGN ${c}`, color: 'ign', h: 18 })),
  ];
  const TOTAL = ROWS.reduce((n, r) => n + r.h, 0);
  const LEFT = 52;
  const W = 900;
  const H = TOTAL + 22;
  const WINDOWS = [20_000, 50_000, 100_000, 200_000, 400_000];
  /** Nice grid step giving 4-10 lines. */
  const gridStep = (us: number) => [1000, 2000, 5000, 10_000, 20_000, 50_000].find((g) => us / g <= 10) ?? 50_000;

  let canvas = $state<HTMLCanvasElement>();

  $effect(() => {
    const end = emu.vt;
    const span = emu.scopeUs;
    void theme.dark; // redraw with the new palette on a theme change
    const c = canvas;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    c.width = W * dpr; c.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const start = end - span;
    const x = (t: number) => LEFT + ((t - start) / span) * (W - LEFT - 6);
    const style = getComputedStyle(c);
    const grid = `rgb(${style.getPropertyValue('--theme-border-subtle')})`;
    const text = `rgb(${style.getPropertyValue('--theme-text-muted')})`;
    const rgb = (v: string) => `rgb(${style.getPropertyValue(v)})`;
    const colors: Record<string, string> = { accent: rgb('--accent'), ign: rgb('--ign'), muted: text };
    ctx.font = '10px ui-monospace, monospace';
    ctx.lineWidth = 1;
    const step = gridStep(span);
    ctx.strokeStyle = grid; ctx.fillStyle = text;
    for (let t = Math.ceil(start / step) * step; t <= end; t += step) {
      ctx.beginPath(); ctx.moveTo(x(t) + 0.5, 0); ctx.lineTo(x(t) + 0.5, TOTAL); ctx.stroke();
      ctx.fillText(`${((t - end) / 1000).toFixed(0)} ms`, x(t) - 14, H - 6);
    }
    const byId = new Map<string, { t: number; v: number }[]>();
    for (const e of emu.events) {
      let a = byId.get(e.id); if (!a) byId.set(e.id, (a = []));
      a.push({ t: e.t, v: e.v });
    }
    let top = 0;
    for (const r of ROWS) {
      const y1 = top + 3, y0 = top + r.h - 3;
      top += r.h;
      ctx.fillStyle = text; ctx.fillText(r.label, 4, y0 - 2);
      ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(LEFT, top + 0.5); ctx.lineTo(W - 6, top + 0.5); ctx.stroke();
      const ev = byId.get(r.id) ?? [];
      ctx.strokeStyle = colors[r.color]!; ctx.lineWidth = 1.5; ctx.beginPath();
      if (r.angle) {
        // rotation 0..720 deg as a sawtooth; the line breaks at the wrap
        const y = (v: number) => y0 - (v / 720) * (y0 - y1);
        let prev: { t: number; v: number } | null = null;
        for (const e of ev) {
          if (e.t < start - span) continue;
          if (prev && e.v > prev.v) { ctx.lineTo(x(e.t), y(e.v)); } else ctx.moveTo(x(e.t), y(e.v));
          prev = e;
        }
        ctx.stroke(); ctx.lineWidth = 1;
        continue;
      }
      let level = 0;
      for (const e of ev) if (e.t < start) level = e.v;
      ctx.moveTo(LEFT, level ? y1 : y0);
      for (const e of ev) {
        if (e.t < start) continue;
        const ex = x(e.t);
        ctx.lineTo(ex, level ? y1 : y0); level = e.v; ctx.lineTo(ex, level ? y1 : y0);
      }
      ctx.lineTo(W - 6, level ? y1 : y0);
      ctx.stroke(); ctx.lineWidth = 1;
    }
  });
</script>

<div class="mb-1 flex items-center gap-2 text-xs text-muted">
  window
  <select class="rounded border border-divider bg-surface px-1 py-0.5" value={emu.scopeUs} onchange={(e) => (emu.scopeUs = Number(e.currentTarget.value))}>
    {#each WINDOWS as w}<option value={w}>{w / 1000} ms</option>{/each}
  </select>
  <span class="text-faint">crank = 60-2 wheel, cam = one window per 720°, angle = engine rotation (0-720° per cycle)</span>
</div>
<canvas bind:this={canvas} style="width:100%;max-width:{W}px;aspect-ratio:{W}/{H}" class="rounded border border-divider bg-surface" aria-label="Crank, cam, rotation, injector and ignition coil traces"></canvas>
