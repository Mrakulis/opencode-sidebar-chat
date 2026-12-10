/**
 * Presentation data for the theme picker.
 *
 * `THEME_IDS` is the contract (`src/protocol.ts` validates `ui.theme` against
 * it); this module only adds what a human needs to choose one: a readable
 * label and a representative accent for the swatch. It lives here rather than
 * in `HeaderBar` because the theme list is its own drawer now, and a drawer
 * should not have to import a header component to colour a dot.
 */
import { THEME_IDS, type ThemeName } from "../../src/protocol";

export interface ThemeEntry {
  id: ThemeName;
  label: string;
  /** Accent the theme is recognised by; the menu and the picker share it. */
  swatch: string;
}

const LABELS: Record<ThemeName, string> = {
  dark: "OpenCode Dark",
  light: "OpenCode Light",
  tokyonight: "Tokyo Night",
  gruvbox: "Gruvbox",
  nord: "Nord",
  catppuccin: "Catppuccin",
};

const SWATCH: Record<ThemeName, string> = {
  dark: "#7c5cff",
  light: "#6b4ddb",
  tokyonight: "#7aa2f7",
  gruvbox: "#fe8019",
  nord: "#88c0d0",
  catppuccin: "#cba6f7",
};

export const THEMES: readonly ThemeEntry[] = THEME_IDS.map((id) => ({
  id,
  label: LABELS[id],
  swatch: SWATCH[id],
}));
