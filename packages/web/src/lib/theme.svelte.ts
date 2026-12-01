import { applyTheme, isDarkTheme, watchSystemTheme, type ThemeChoice } from '@emdzej/bimmerz-theme';

const KEY = 'ms43emu.theme';
const ORDER: ThemeChoice[] = ['system', 'light', 'dark'];

class Theme {
  choice = $state<ThemeChoice>((localStorage.getItem(KEY) as ThemeChoice | null) ?? 'system');
  /** Resolved: is the page dark right now (the scope canvas redraws on this). */
  dark = $state(isDarkTheme(this.choice));

  constructor() {
    this.apply();
    watchSystemTheme(() => { if (this.choice === 'system') this.apply(); });
  }
  private apply() { applyTheme(this.choice); this.dark = isDarkTheme(this.choice); }
  cycle() {
    this.choice = ORDER[(ORDER.indexOf(this.choice) + 1) % ORDER.length]!;
    localStorage.setItem(KEY, this.choice);
    this.apply();
  }
}

export const theme = new Theme();
