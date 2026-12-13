// Ported from herdr-app src/ui/drafts.ts at 5772389 (same API).
// What is typed but not sent, per agent (chatKey: host + terminal address). The composer keeps its text here,
// so it survives leaving the screen; other screens add to it (Files: "Insert path").
// herdr-web: drafts are also kept in localStorage (`herdr-web.chat.drafts`, written 500 ms after a change),
// so they survive a reload.
import { useSyncExternalStore } from "react";
import type { ChatKey } from "./key";
import { getJsonNow, setJsonNow } from "./storage";

const SAVE_KEY = "drafts";
const drafts = new Map<ChatKey, string>(Object.entries(getJsonNow<Record<string, string>>(SAVE_KEY, {})).filter(([, v]) => typeof v === "string" && !!v) as [ChatKey, string][]);
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};

let saveTimer: ReturnType<typeof setTimeout> | null = null;
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    setJsonNow(SAVE_KEY, Object.fromEntries(drafts));
  }, 500);
}

export const getDraft = (key: ChatKey) => drafts.get(key) ?? "";

export function setDraft(key: ChatKey, text: string) {
  if (text) drafts.set(key, text);
  else drafts.delete(key);
  save();
  emit();
}

/** Adds text to the draft with a space between, as herdr-web pastes paths (no Enter). */
export function insertIntoDraft(key: ChatKey, text: string) {
  const now = getDraft(key);
  setDraft(key, now && !/\s$/.test(now) ? `${now} ${text} ` : `${now}${text} `);
}

export function useDraft(key: ChatKey): string {
  return useSyncExternalStore(
    (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    () => getDraft(key),
    () => "",
  );
}

// Paths waiting to be typed into a terminal (Files > "Insert path into the terminal"); the terminal takes them
// when it is on screen.
const inserts = new Map<ChatKey, string[]>();

export function queueTerminalInsert(key: ChatKey, path: string) {
  inserts.set(key, [...(inserts.get(key) ?? []), path]);
  emit();
}

export function takeTerminalInserts(key: ChatKey): string[] {
  const list = inserts.get(key) ?? [];
  if (list.length) {
    inserts.delete(key);
    emit();
  }
  return list;
}

/** How many paths wait for this terminal. */
export function useTerminalInserts(key: ChatKey): number {
  return useSyncExternalStore(
    (fn) => (listeners.add(fn), () => void listeners.delete(fn)),
    () => inserts.get(key)?.length ?? 0,
    () => 0,
  );
}
