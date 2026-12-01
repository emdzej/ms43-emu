import type { Config } from 'tailwindcss';
import bimmerzPreset from '@emdzej/bimmerz-theme';

/** ms43-emu accent: sky blue. Everything else comes from the shared bimmerz tokens. */
export default {
  presets: [bimmerzPreset],
  content: ['./index.html', './src/**/*.{ts,svelte}'],
  theme: { extend: { colors: { accent: { DEFAULT: '#38bdf8', muted: '#0369a1' } } } },
} satisfies Config;
