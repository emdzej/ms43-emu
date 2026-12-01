<script lang="ts">
  import { emu, SCOPE_US } from '../lib/emu.svelte';
  import { theme } from '../lib/theme.svelte';

  /** Rows, top to bottom: injectors then coils, in cylinder order. */
  const ROWS = [1, 2, 3, 4, 5, 6].flatMap((c) => [{ id: `inj_${c}`, label: `INJ ${c}`, color: 'accent' }]).concat(
    [1, 2, 3, 4, 5, 6].map((c) => ({ id: `ign_${c}`, label: `IGN ${c}`, color: 'ign' })),
  );
  const ROW_H = 18;
  const LEFT = 52;
  const W = 900;
  const H = ROWS.length * ROW_H + 22;

  let canvas = $state<HTMLCanvasElement>();

  $effect(() => {
    const end = emu.vt;
    void theme.dark; // redraw with the new palette on a theme change
    const c = canvas;
    if (!c) return;
    const ctx = c.getContext('2d')!;
    const dpr = window.devicePixelRatio || 1;
    c.width = W * dpr; c.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    const start = end - SCOPE_US;
    const x = (t: number) => LEFT + ((t - start) / SCOPE_US) * (W - LEFT - 6);
    const style = getComputedStyle(c);
    const grid = `rgb(${style.getPropertyValue('--theme-border-subtle')})`;
    const text = `rgb(${style.getPropertyValue('--theme-text-muted')})`;
    const rgb = (v: string) => `rgb(${style.getPropertyValue(v)})`;
    const colors: Record<string, string> = { accent: rgb('--accent'), ign: rgb('--ign') };
    ctx.font = '10px ui-monospace, monospace';
    ctx.lineWidth = 1;
    // 50 ms grid
    ctx.strokeStyle = grid; ctx.fillStyle = text;
    for (let t = Math.ceil(start / 50_000) * 50_000; t <= end; t += 50_000) {
      ctx.beginPath(); ctx.moveTo(x(t) + 0.5, 0); ctx.lineTo(x(t) + 0.5, ROWS.length * ROW_H); ctx.stroke();
      ctx.fillText(`${((t - end) / 1000).toFixed(0)} ms`, x(t) - 14, H - 6);
    }
    const byId = new Map<string, { t: number; v: number }[]>();
    for (const e of emu.events) {
      let a = byId.get(e.id); if (!a) byId.set(e.id, (a = []));
      a.push({ t: e.t, v: e.v });
    }
    ROWS.forEach((r, i) => {
      const y1 = i * ROW_H + 3, y0 = (i + 1) * ROW_H - 3;
      ctx.fillStyle = text; ctx.fillText(r.label, 4, y0 - 2);
      ctx.strokeStyle = grid; ctx.beginPath(); ctx.moveTo(LEFT, (i + 1) * ROW_H + 0.5); ctx.lineTo(W - 6, (i + 1) * ROW_H + 0.5); ctx.stroke();
      const ev = byId.get(r.id) ?? [];
      let level = 0;
      for (const e of ev) if (e.t < start) level = e.v;
      ctx.strokeStyle = colors[r.color]!; ctx.lineWidth = 1.5; ctx.beginPath();
      let cx = LEFT;
      ctx.moveTo(cx, level ? y1 : y0);
      for (const e of ev) {
        if (e.t < start) continue;
        const ex = x(e.t);
        ctx.lineTo(ex, level ? y1 : y0); level = e.v; ctx.lineTo(ex, level ? y1 : y0); cx = ex;
      }
      ctx.lineTo(W - 6, level ? y1 : y0);
      ctx.stroke(); ctx.lineWidth = 1;
    });
  });
</script>

<canvas bind:this={canvas} style="width:100%;max-width:{W}px;aspect-ratio:{W}/{H}" class="rounded border border-divider bg-surface" aria-label="Injector and ignition coil traces"></canvas>
