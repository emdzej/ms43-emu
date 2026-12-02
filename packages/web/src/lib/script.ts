/**
 * Input scripts: CSV with a header `t,<signal>,<signal>...`, t in seconds of ECU virtual time since the
 * script started. A row sets every non-empty cell at that time (inputs stay as set until changed).
 * Lines starting with `#` are comments.
 */
export interface ScriptRow { t: number; set: [string, number][] }
export interface InputDef { id: string; dir: string; kind: string }

export function parseScript(csv: string, defs: InputDef[]): ScriptRow[] {
  const ok = new Map(defs.filter((d) => d.dir === 'in' && d.kind !== 'bytes').map((d) => [d.id, d]));
  const lines = csv.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) throw new Error('script is empty');
  const head = lines[0]!.split(',').map((c) => c.trim());
  if (!['t', 'time', 'time_s'].includes(head[0]!.toLowerCase())) throw new Error('first column must be t (seconds)');
  const cols = head.slice(1);
  const bad = cols.filter((c) => !ok.has(c));
  if (bad.length) throw new Error(`unknown or non-input signal(s): ${bad.join(', ')}`);
  const rows: ScriptRow[] = [];
  lines.slice(1).forEach((line, n) => {
    const cells = line.split(',').map((c) => c.trim());
    const t = Number(cells[0]);
    if (!Number.isFinite(t) || t < 0) throw new Error(`row ${n + 2}: bad time '${cells[0]}'`);
    const set: [string, number][] = [];
    cols.forEach((id, i) => {
      const c = cells[i + 1];
      if (c === undefined || c === '') return;
      const v = Number(c);
      if (!Number.isFinite(v)) throw new Error(`row ${n + 2}: '${c}' is not a number (${id})`);
      set.push([id, v]);
    });
    rows.push({ t, set });
  });
  return rows.sort((a, b) => a.t - b.t);
}

/** Recorded changes -> CSV: one row of all inputs at t=0, then one row per change. */
export function formatScript(cols: string[], initial: Record<string, number>, changes: { t: number; id: string; v: number }[]): string {
  const num = (n: number) => String(Math.round(n * 1e6) / 1e6);
  const out = [`t,${cols.join(',')}`, `0,${cols.map((c) => num(initial[c] ?? 0)).join(',')}`];
  for (const c of changes) out.push(`${num(c.t)},${cols.map((x) => (x === c.id ? num(c.v) : '')).join(',')}`);
  return out.join('\n') + '\n';
}
