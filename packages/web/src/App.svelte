<script lang="ts">
  import { emu } from './lib/emu.svelte';
  import Inputs from './components/Inputs.svelte';
  import Outputs from './components/Outputs.svelte';
  import Scope from './components/Scope.svelte';
  import Kline from './components/Kline.svelte';
  import Connect from './components/Connect.svelte';
  import Script from './components/Script.svelte';
  import Serial from './components/Serial.svelte';
  import { theme } from './lib/theme.svelte';

  let patch = $state(false);
  let local = $state<string | null>(null);
  let base = $state<File | null>(null);
  let cal = $state<File | null>(null);
  let dragBase = $state(false);
  let dragCal = $state(false);
  let calReset = $state(true);
  let calInput = $state<HTMLInputElement>();

  const calOk = (f: File) => f.size === 0x10000 || f.size === 0x80000;
  const calMsg = (f: File) => `${f.name} is ${f.size} bytes; a calibration is 65536 bytes (64 KB, the 0x70000 region) or a full 524288-byte image.`;

  function pickBase(file: File | undefined) {
    local = null;
    if (!file) return;
    if (file.size !== 0x80000) { local = `${file.name} is ${file.size} bytes; an MS43 image is 524288 bytes (512 KB).`; return; }
    base = file;
  }
  function pickCal(file: File | undefined) {
    local = null;
    if (!file) return;
    if (!calOk(file)) { local = calMsg(file); return; }
    cal = file;
  }
  async function boot() {
    if (!base) return;
    const c = cal ? { name: cal.name, buf: await cal.arrayBuffer() } : undefined;
    emu.load(base, await base.arrayBuffer(), patch, c);
  }
  /** Runtime calibration swap while the ECU runs. */
  async function swapCal(file: File | undefined) {
    local = null;
    if (!file) return;
    if (!calOk(file)) { local = calMsg(file); return; }
    emu.loadCalibration(file.name, await file.arrayBuffer(), calReset);
    if (calInput) calInput.value = '';
  }
  const secs = $derived((emu.vt / 1e6).toFixed(1));
  const rpm = $derived(Math.round(emu.snap['engine_rpm'] ?? 0));
  const angle = $derived(Math.round(emu.snap['crank_angle_deg'] ?? 0));
</script>

<div class="mx-auto flex min-h-full max-w-7xl flex-col px-6 py-4">
  <header class="mb-4 flex items-center gap-4">
    <h1 class="whitespace-nowrap text-xl font-bold tracking-wider"><span class="text-accent">MS43</span>-EMU</h1>
    <span class="hidden text-xs text-faint md:inline">
      <a href="https://github.com/emdzej/ms43-emu/releases" target="_blank" rel="noopener noreferrer" class="transition hover:text-foreground">{__APP_VERSION__}</a>
      · Siemens MS43 DME emulator ·
      <a href="https://ms43-wiki.bimmerz.app" target="_blank" rel="noopener noreferrer" class="underline transition hover:text-foreground" title="Memory map, DS2, fault codes, pinout and maps for the MS43">MS43 wiki</a>
    </span>
    <a href="https://github.com/emdzej/ms43-emu" target="_blank" rel="noopener noreferrer" class="text-faint transition hover:text-foreground" title="ms43-emu on GitHub" aria-label="ms43-emu on GitHub">
      <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" width="16" height="16" fill="currentColor" aria-hidden="true">
        <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.013 8.013 0 0 0 16 8c0-4.42-3.58-8-8-8z" />
      </svg>
    </a>
    <span class="grow"></span>
    <button class="rounded px-2 py-1 text-xs text-faint transition hover:text-foreground" onclick={() => theme.cycle()} title="Theme: {theme.choice} (click to change)" aria-label="Theme: {theme.choice}">
      {theme.choice === 'system' ? '◐ auto' : theme.choice === 'light' ? '☀ light' : '☾ dark'}
    </button>
    {#if emu.phase === 'on'}
      <span class="min-w-0 max-w-[28rem] truncate text-sm text-muted" title="{emu.fileName}{emu.calName ? ` + cal ${emu.calName}` : ''}">{emu.fileName}{emu.calName ? ` + cal ${emu.calName}` : ''}{emu.patchApplied ? ' · patched in memory' : ''}</span>
      <button class="rounded px-3 py-1 text-sm text-muted hover:text-foreground" onclick={() => emu.stop()}>Close image</button>
    {/if}
  </header>

  {#if emu.error}<p class="mb-3 text-sm text-m-red">{emu.error}</p>{/if}

  {#if emu.phase !== 'on'}
    <section class="max-w-2xl space-y-4">
      <p class="text-sm text-muted">
        Runs a Siemens MS43 firmware image on an emulated C167 in your browser, with simulated sensors and observable
        injector and ignition outputs. The image is read locally and never uploaded. No firmware is bundled: open your own
        512 KB image (developed against the stock 430069, E46 M54B25 EU4). Background on the firmware, DS2 and pinout:
        <a href="https://ms43-wiki.bimmerz.app" target="_blank" rel="noopener noreferrer" class="text-accent underline">the MS43 wiki</a>.
      </p>
      <div class="grid gap-3 sm:grid-cols-2">
        <label
          class="flex cursor-pointer flex-col items-center gap-1 rounded border-2 border-dashed px-4 py-8 text-center text-sm transition {dragBase ? 'border-accent text-foreground' : base ? 'border-accent/60 text-foreground' : 'border-rule text-muted hover:border-accent'}"
          ondragover={(e) => { e.preventDefault(); dragBase = true; }}
          ondragleave={() => (dragBase = false)}
          ondrop={(e) => { e.preventDefault(); dragBase = false; pickBase(e.dataTransfer?.files[0]); }}
        >
          <span class="text-xs uppercase tracking-wider text-faint">Base image</span>
          <span class="break-all text-foreground">{base ? base.name : 'Open an MS43 image (.bin)'}</span>
          <span class="text-xs text-faint">full 512 KB, click or drop</span>
          <input type="file" accept=".bin" class="sr-only" disabled={emu.phase === 'loading'} onchange={(e) => pickBase(e.currentTarget.files?.[0])} />
        </label>
        <label
          class="flex cursor-pointer flex-col items-center gap-1 rounded border-2 border-dashed px-4 py-8 text-center text-sm transition {dragCal ? 'border-accent text-foreground' : cal ? 'border-accent/60 text-foreground' : 'border-rule text-muted hover:border-accent'}"
          ondragover={(e) => { e.preventDefault(); dragCal = true; }}
          ondragleave={() => (dragCal = false)}
          ondrop={(e) => { e.preventDefault(); dragCal = false; pickCal(e.dataTransfer?.files[0]); }}
        >
          <span class="text-xs uppercase tracking-wider text-faint">Calibration (optional)</span>
          <span class="break-all text-foreground">{cal ? cal.name : 'Use a different calibration'}</span>
          <span class="text-xs text-faint">64 KB cal region, or a full image whose cal is taken</span>
          <input type="file" accept=".bin" class="sr-only" disabled={emu.phase === 'loading'} onchange={(e) => pickCal(e.currentTarget.files?.[0])} />
        </label>
      </div>
      {#if cal}<button class="text-xs text-faint underline hover:text-foreground" onclick={() => (cal = null)}>clear calibration (use the one inside the base image)</button>{/if}
      <label class="flex items-start gap-2 text-sm">
        <input type="checkbox" bind:checked={patch} class="mt-1 accent-accent" />
        <span>
          <span class="text-foreground">Apply the community immobiliser bypass</span>
          <span class="block text-xs text-faint">Needed to make the engine run on the bench: without the EWS the firmware keeps injection and ignition off. Applied to the in-memory copy only, checksums fixed; your file is untouched. Stock 430069 only.</span>
        </span>
      </label>
      <button class="rounded bg-accent px-4 py-1.5 text-sm font-semibold text-on-accent disabled:opacity-40" disabled={!base || emu.phase === 'loading'} onclick={() => void boot()}>{emu.phase === 'loading' ? 'Booting…' : 'Boot ECU'}</button>
      {#if local}<p class="text-sm text-m-red">{local}</p>{/if}
    </section>
  {:else}
    <div class="mb-4 flex flex-wrap items-center gap-3 rounded border border-divider bg-surface px-3 py-2 text-sm">
      <button class="rounded bg-accent px-3 py-1 font-semibold text-on-accent" onclick={() => emu.start()} title="Crank at 250 rpm for 1.5 s, then idle at 800 rpm">Start engine</button>
      <button class="rounded bg-elevated px-3 py-1 hover:text-accent" onclick={() => { emu.set('engine_rpm', 0); }}>Stop</button>
      <button class="rounded bg-elevated px-3 py-1 hover:text-accent" onclick={() => emu.pause(!emu.paused)}>{emu.paused ? 'Resume' : 'Pause'}</button>
      <button class="rounded bg-elevated px-3 py-1 hover:text-accent" onclick={() => emu.reset()} title="Power-on reset of the ECU">Reset ECU</button>
      <label class="flex items-center gap-2 text-muted">speed
        <select class="rounded border border-divider bg-surface px-1 py-0.5" onchange={(e) => emu.speed(Number(e.currentTarget.value))}>
          <option value="1">1×</option><option value="0.5">0.5×</option><option value="0.25">0.25×</option><option value="0.1">0.1×</option><option value="2">2×</option>
        </select>
      </label>
      <span class="grow"></span>
      <label class="flex cursor-pointer items-center gap-1 rounded bg-elevated px-3 py-1 hover:text-accent" title="Replace the calibration region while the ECU runs. Sensor curves are re-read immediately.">
        Load calibration…
        <input bind:this={calInput} type="file" accept=".bin" class="sr-only" onchange={(e) => void swapCal(e.currentTarget.files?.[0])} />
      </label>
      <label class="flex items-center gap-1 text-xs text-muted" title="The firmware caches many calibration values in RAM at start-up; restart to make it re-read them all."><input type="checkbox" bind:checked={calReset} class="accent-accent" />restart ECU</label>
      <span class="tabular-nums text-muted">{rpm} rpm · {angle}° · t = {secs} s · {emu.ratio.toFixed(2)}× real time</span>
    </div>

    <div class="grid gap-6 lg:grid-cols-[minmax(0,26rem)_minmax(0,1fr)]">
      <div>
        <h2 class="mb-2 text-sm font-semibold uppercase tracking-wider text-muted">Inputs</h2>
        <Inputs />
      </div>
      <div class="space-y-6">
        <section>
          <h2 class="mb-2 text-sm font-semibold uppercase tracking-wider text-muted">Outputs</h2>
          <Outputs />
        </section>
        <section>
          <h2 class="mb-2 text-sm font-semibold uppercase tracking-wider text-muted">Scope <span class="font-normal normal-case text-faint">virtual time</span></h2>
          <Scope />
        </section>
        <section>
          <h2 class="mb-2 text-sm font-semibold uppercase tracking-wider text-muted">Connect <span class="font-normal normal-case text-faint">external inputs / outputs over WebSocket</span></h2>
          <Connect />
          <h3 class="mb-1 mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Serial K-line <span class="font-normal normal-case text-faint">real DS2 tester</span></h3>
          <Serial />
          <h3 class="mb-1 mt-4 text-xs font-semibold uppercase tracking-wider text-muted">Input script <span class="font-normal normal-case text-faint">replay / record</span></h3>
          <Script />
        </section>
        <section>
          <h2 class="mb-2 text-sm font-semibold uppercase tracking-wider text-muted">K-line (DS2)</h2>
          <Kline />
        </section>
      </div>
    </div>
  {/if}
</div>
