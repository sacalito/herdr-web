// herdr-web stand-in for herdr-app src/ui/theme.ts. The colors are herdr-web's (web/theme.ts sets every theme
// color as a CSS variable `--<name>` on :root, same names as the app's ThemeColors).
//
// How chat components style themselves (in this order of preference):
// 1. CSS classes in a CSS file next to the component (`web/chat/<area>.css`, imported from the .tsx:
//    `import "./chat.css"`), class names prefixed `chat-`, colors only as `var(--<name>)`, fonts
//    `var(--ui-font)` / `var(--mono-font)`. Theme changes then need no re-render.
// 2. Inline styles from `C` (`C.muted` = "var(--muted)") or `alpha(C.blocked, 0.14)` (color-mix).
// 3. Ported app style objects: `const useStyles = themed((t) => ({ box: {...} }))` gives React CSSProperties
//    (write them as CSS: `paddingInline`, `border: "1px solid ..."`; RN-only keys do nothing). `t.colors.*` are
//    var refs here too; `useTheme()` gives the real hex values (re-renders on theme change) when one is needed.
import type { CSSProperties } from "react";
import { THEMES as WEB_THEMES, current, useTheme as useWebTheme } from "../theme";
export { spaceFill } from "../components/bits";

export type ThemeColors = {
  accent: string; accent_foreground: string;
  background: string; surface: string; canvas: string; chrome: string; raised: string; popover: string;
  hover: string; selected: string; selection: string; input: string; border: string; ring: string;
  foreground: string; muted: string; dim: string; solid: string; solid_foreground: string;
  working: string; blocked: string; done: string; idle: string; unknown: string;
  cursor: string; terminal_foreground: string;
  ansi0: string; ansi1: string; ansi2: string; ansi3: string; ansi4: string; ansi5: string; ansi6: string; ansi7: string;
  ansi8: string; ansi9: string; ansi10: string; ansi11: string; ansi12: string; ansi13: string; ansi14: string; ansi15: string;
};

export type Theme = { name: string; light: boolean; colors: ThemeColors };
/** The theme a component draws with. */
export type AppTheme = Theme;

export const THEMES = WEB_THEMES as unknown as Theme[];

const NAMES = Object.keys(THEMES[0]!.colors) as (keyof ThemeColors)[];

/** Every color as its CSS variable: `C.muted` = "var(--muted)". Follows the theme with no re-render. */
export const C = Object.fromEntries(NAMES.map((k) => [k, `var(--${k})`])) as ThemeColors;

/** The theme now, real hex colors; re-renders when the theme changes. */
export function useTheme(): AppTheme {
  return useWebTheme() as unknown as AppTheme;
}

/** The theme now, outside React. */
export const theme = () => current() as unknown as AppTheme;

/**
 * Styles made once (as React CSSProperties): `const useStyles = themed((t) => ({ ... }))`, then
 * `const s = useStyles()`. `t.colors.*` are CSS variable refs (`var(--x)`), so they never need re-making.
 */
type Styles = Record<string, CSSProperties>;
export function themed<T extends Styles>(make: (t: AppTheme) => T): () => T {
  let made: T | null = null;
  return () => (made ??= make({ name: "css", light: false, colors: C }));
}

/**
 * Font families. The app's names carry the weight; CSS needs it apart: use `fontStyle("semibold")`
 * (family + weight) or `font.semibold` with `weight.semibold`.
 */
export const font = {
  regular: "var(--ui-font)",
  medium: "var(--ui-font)",
  semibold: "var(--ui-font)",
  bold: "var(--ui-font)",
  mono: "var(--mono-font)",
  monoMedium: "var(--mono-font)",
  monoBold: "var(--mono-font)",
} as const;
export const weight: Record<keyof typeof font, number> = { regular: 400, medium: 500, semibold: 600, bold: 700, mono: 400, monoMedium: 500, monoBold: 700 };
export const fontStyle = (k: keyof typeof font): CSSProperties => ({ fontFamily: font[k], fontWeight: weight[k] });

/**
 * A color with a new alpha 0..1. #rrggbb / #rrggbbaa = hex out (the app's), anything else (`var(--x)`,
 * `C.blocked`) = `color-mix(in srgb, <color> N%, transparent)`.
 */
export function alpha(color: string, a: number): string {
  if (!color.startsWith("#")) return `color-mix(in srgb, ${color} ${Math.round(Math.max(0, Math.min(1, a)) * 1000) / 10}%, transparent)`;
  const hex = color.replace("#", "");
  const rgb = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex.slice(0, 6);
  const base = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  const v = Math.round(Math.max(0, Math.min(1, a * base)) * 255);
  return `#${rgb}${v.toString(16).padStart(2, "0")}`;
}

export const radius = { sm: 8, md: 12, lg: 16, xl: 22 } as const;
/** side gutter */
export const GUTTER = 16;
/** chat content never grows wider than this */
export const MAX_WIDTH = 720;
