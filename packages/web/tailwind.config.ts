import type { Config } from 'tailwindcss';
import bimmerzPreset from '@emdzej/bimmerz-theme';

/** ms43-emu accent: sky blue (sky-600 on light, sky-400 on dark, set in app.css). Everything else comes from the shared bimmerz tokens. */
export default {
  presets: [bimmerzPreset],
  content: ['./index.html', './src/**/*.{ts,svelte}'],
  theme: { extend: { colors: { accent: { DEFAULT: 'rgb(var(--accent) / <alpha-value>)' }, 'on-accent': 'rgb(var(--accent-fg) / <alpha-value>)', ign: 'rgb(var(--ign) / <alpha-value>)' } } },
} satisfies Config;
