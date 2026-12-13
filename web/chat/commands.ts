// Ported from herdr-app src/ui/chat/commands.ts at 5772389 (verbatim).
// Slash commands in the chat. Most are simply sent to the agent; /resume opens the app's own session picker.
// Two small stores live here so the composer, the pane menu and the chat view can talk without props:
// - the resume picker (which chat asked for it, with which search words)
// - "a command is running" per chat (Resuming…, Running /clear…), shown until the conversation changes
import { useSyncExternalStore } from "react";

export const SLASH_COMMANDS = [
  { name: "/resume", hint: "Pick up a past session" },
  { name: "/clear", hint: "Start a fresh conversation" },
  { name: "/compact", hint: "Summarize to free up context" },
] as const;

/** "/resume" or "/resume some words" -> the words ("" for none); anything else -> null. */
export function resumeQuery(text: string): string | null {
  const m = /^\/resume(?:\s+(.*))?$/s.exec(text.trim());
  return m ? (m[1] ?? "").trim() : null;
}

/** The command a message starts with ("/clear"), or null for a normal message. */
export const slashCommand = (text: string) => /^\/[a-z][\w-]*/i.exec(text.trim())?.[0] ?? null;

const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

// -- the resume picker

type ResumeRequest = { address: string; query: string; n: number };
let request: ResumeRequest | null = null;
let n = 0;

export function openResume(address: string, query = "") {
  request = { address, query, n: ++n };
  emit();
}

export function closeResume() {
  request = null;
  emit();
}

/** The open picker for this chat, or null. */
export function useResumeRequest(address: string): ResumeRequest | null {
  const r = useSyncExternalStore(subscribe, () => request, () => null);
  return r?.address === address ? r : null;
}

// -- a command on its way

type Running = { label: string; /** what the conversation looked like when it was sent */ seen: string };
const running = new Map<string, Running>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** Shows `label` under this chat until its conversation changes (or 10 s pass). */
export function setRunning(address: string, label: string, seen: string) {
  running.set(address, { label, seen });
  clearTimeout(timers.get(address));
  timers.set(address, setTimeout(() => clearRunning(address), 10_000));
  emit();
}

export function clearRunning(address: string) {
  if (!running.delete(address)) return;
  clearTimeout(timers.get(address));
  timers.delete(address);
  emit();
}

export function useRunning(address: string): Running | null {
  return useSyncExternalStore(subscribe, () => running.get(address) ?? null, () => null);
}
