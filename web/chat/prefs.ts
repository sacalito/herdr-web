// herdr-web stand-in for herdr-app src/ui/prefs.ts: only what the chat uses. Kept in localStorage
// `herdr-web.chat.prefs`. paneViews = Chat or Terminal, as each pane was left (chatKey -> view), the last 300.
import { useSyncExternalStore } from "react";
import { getJsonNow, setJsonNow } from "./storage";

export type Prefs = {
  /** Chat or Terminal, as each pane was left (chatKey -> view), so opening it again shows the same one; the last 300 */
  paneViews: Record<string, "chat" | "terminal">;
  /** the app's Settings switches the chat reads; fixed here */
  sound: boolean;
  haptics: boolean;
};

const KEY = "prefs";
const DEFAULTS: Prefs = { paneViews: {}, sound: true, haptics: false };

let current: Prefs = { ...DEFAULTS, ...getJsonNow<Partial<Prefs>>(KEY, {}) };
const listeners = new Set<() => void>();

/** Same as the app's (loaded at once here). */
export async function loadPrefs(): Promise<Prefs> {
  return current;
}

export const prefs = () => current;

export function setPrefs(patch: Partial<Prefs>) {
  current = { ...current, ...patch };
  for (const fn of listeners) fn();
  setJsonNow(KEY, current);
}

/** Remembers which view a pane was left on (a pane is one agent or terminal on one host: its chatKey). */
export function rememberPaneView(key: string, view: "chat" | "terminal") {
  if (current.paneViews[key] === view) return;
  const kept = Object.entries(current.paneViews).filter(([k]) => k !== key).slice(-299);
  setPrefs({ paneViews: Object.fromEntries([...kept, [key, view]]) });
}

/** herdr-web: the view a pane was left on, or undefined (the caller picks: agents Chat, terminals Terminal). */
export const paneView = (key: string): "chat" | "terminal" | undefined => current.paneViews[key];

const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

export function usePrefs(): Prefs {
  return useSyncExternalStore(subscribe, prefs, prefs);
}
