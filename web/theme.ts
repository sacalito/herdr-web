// Themes: the Herdr app's own (exact colors, from the Herdr app 0.1.16, Apache-2.0). Every color becomes a CSS variable --<name>;
// terminals take the ANSI palette. "system" follows the OS: graphite dark, paper light.
// A browser with no choice of its own gets the server's default (.env HERDR_WEB_THEME, via /api/me).
import type { ITheme } from "@xterm/xterm";
import { useEffect, useState } from "react";
import all from "./themes.json";

type ThemeDef = { name: string; light: boolean; colors: Record<string, string> };

/** win98 is that layout's own theme in the Herdr app: not offered here. */
export const THEMES = (all as ThemeDef[]).filter((t) => t.name !== "win98");
export const CHOICES = ["system", ...THEMES.map((t) => t.name)];

const KEY = "herdr-web.theme";
/** The server's default, cached so the next load paints with it before /api/me answers. */
const DEFAULT_KEY = "herdr-web.theme-default";
const listeners = new Set<() => void>();
const dark = window.matchMedia("(prefers-color-scheme: dark)");

export function choice(): string {
  try {
    const c = localStorage.getItem(KEY);
    if (c && CHOICES.includes(c)) return c;
    const d = localStorage.getItem(DEFAULT_KEY);
    if (d && CHOICES.includes(d)) return d;
  } catch {}
  return "system";
}

/** The server's default theme (HERDR_WEB_THEME); unknown or empty = "system". */
export function setDefault(name: string | undefined) {
  try {
    if (name && CHOICES.includes(name)) localStorage.setItem(DEFAULT_KEY, name);
    else localStorage.removeItem(DEFAULT_KEY);
  } catch {}
  apply();
}

export function current(): ThemeDef {
  const c = choice();
  const name = c === "system" ? (dark.matches ? "graphite" : "paper") : c;
  return THEMES.find((t) => t.name === name) ?? THEMES[0]!;
}

export function terminalTheme(t = current()): ITheme {
  const c = t.colors;
  return {
    background: c.background,
    foreground: c.terminal_foreground ?? c.foreground,
    cursor: c.cursor,
    cursorAccent: c.background,
    selectionBackground: c.selection,
    black: c.ansi0, red: c.ansi1, green: c.ansi2, yellow: c.ansi3,
    blue: c.ansi4, magenta: c.ansi5, cyan: c.ansi6, white: c.ansi7,
    brightBlack: c.ansi8, brightRed: c.ansi9, brightGreen: c.ansi10, brightYellow: c.ansi11,
    brightBlue: c.ansi12, brightMagenta: c.ansi13, brightCyan: c.ansi14, brightWhite: c.ansi15,
  };
}

export function apply() {
  const t = current();
  const root = document.documentElement;
  for (const [k, v] of Object.entries(t.colors)) root.style.setProperty(`--${k}`, v);
  root.style.colorScheme = t.light ? "light" : "dark";
  for (const fn of listeners) fn();
}

export function setChoice(c: string) {
  try {
    localStorage.setItem(KEY, c);
  } catch {}
  apply();
}

/** Re-renders on theme change; returns the theme now in use. */
export function useTheme() {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return current();
}

export function onThemeChange(fn: () => void) {
  listeners.add(fn);
  return () => void listeners.delete(fn);
}

dark.addEventListener("change", () => choice() === "system" && apply());
