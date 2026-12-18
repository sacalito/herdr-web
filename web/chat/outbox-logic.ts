// Ported from herdr-app src/ui/chat/outbox-logic.ts at 90c50b1 (herdr-web: import path only).
// The outbox's rules, apart from React and the phone's storage (tested in tools/core/outbox.test.ts).
// A message is in the outbox from the moment it is sent until the agent's transcript has it. There is no
// message id on the way (terminal.send pastes text), so reading the transcript is the only dedupe.
import type { ChatMessage } from "../core/contract";

/**
 * - waiting: no connection; goes out by itself on reconnect if younger than SEND_WINDOW_MS
 * - sending: on its way
 * - queued: delivered while the agent worked; it takes it when the turn ends
 * - sent: delivered, not in the transcript yet
 * - failed: the agent's machine said no (nothing was typed)
 * - unsure: the app stopped or the call timed out after it went out: it may have arrived
 */
export type OutState = "waiting" | "sending" | "queued" | "sent" | "failed" | "unsure";
const STATES: OutState[] = ["waiting", "sending", "queued", "sent", "failed", "unsure"];

export type Out = {
  id: string;
  text: string;
  /** the typed words alone when attachment paths follow them (the agent may turn a path into an image); "" = attachments only */
  words?: string;
  /** when it was written (ms) */
  time: number;
  /** when it last went out (ms): the transcript is searched from here */
  sentAt?: number;
  state: OutState;
  error?: string;
  /** sent while a menu was open: goes through feed.choose */
  viaPrompt?: boolean;
  /** a stopped message went in front of it (session.send): the transcript has both as one, this one's text last */
  joined?: boolean;
  /** read the transcript before sending (it may already be there: Retry, Send again) */
  check?: boolean;
  /** that read is happening now */
  checking?: boolean;
  /** the person saw that the read could not tell (a busy agent): the next try sends without it */
  force?: boolean;
};

/** A waiting message older than this is never sent by itself: it asks "Send now / Delete". */
export const SEND_WINDOW_MS = 10 * 60_000;
/** The phone's clock and the machine's may differ: a transcript message this much older still counts. */
export const CLOCK_SLACK_MS = 15_000;
/** Delivered ones the transcript never showed (another program, a cleared chat) go after an hour. */
const KEEP_DELIVERED_MS = 3600_000;
const KEEP_MS = 7 * 24 * 3600_000;

export const norm = (s: string) => s.replace(/\s+/g, " ").trim();
const textOf = (m: ChatMessage) => m.blocks.map((b) => (b.kind === "text" ? b.text : "")).join(" ");

/** Is this transcript message the outbox entry? Its full text, written after it went out. */
export function matches(out: Out, m: ChatMessage): boolean {
  if (m.role !== "user" || m.time < (out.sentAt ?? out.time) - CLOCK_SLACK_MS) return false;
  // Claude Code puts "[Image #N]" where an attached image was, before or after the typed words
  const have = norm(textOf(m).replace(/\[Image #\d+\]/g, " "));
  if (have === norm(out.text)) return true;
  // sent after a stopped message: "<stopped one> <this one>" (2026-12-18: it stayed as a second, "Sent" bubble)
  if (out.joined && have.endsWith(norm(out.words ?? out.text)) && norm(out.words ?? out.text)) return true;
  if (out.words === undefined) return false;
  const words = norm(out.words);
  // attachments alone (no words): the agent's message is only its images ("[Image #10]" + the picture)
  if (!words) return !have && (/\[Image #\d+\]/.test(textOf(m)) || m.blocks.some((b) => b.kind === "image"));
  return have.startsWith(words);
}

/**
 * The entries the transcript now has. Each user message answers for one entry at most, and never for one
 * that was already settled (`claimed` = their ids), so "continue" sent twice is two messages.
 */
export function settle(list: Out[], messages: ChatMessage[], claimed: ReadonlySet<string>, now = Date.now()): { left: Out[]; used: string[]; expired: boolean } {
  const users = messages.filter((m) => m.role === "user" && !claimed.has(m.id)).slice(-50);
  // a /clear started a new conversation: what was delivered before it will never show up in this one
  const cleared = messages.reduce((t, m) => (m.role === "user" && /^\/clear\b/.test(norm(textOf(m))) ? Math.max(t, m.time) : t), 0);
  const used: string[] = [];
  let expired = false;
  const left = list.filter((o) => {
    if (o.state === "waiting") return true;
    if ((o.state === "sent" || o.state === "queued") && (o.sentAt ?? o.time) < cleared) {
      expired = true;
      return false;
    }
    // delivered and never seen (a cleared chat, another program): gone after an hour, not only at the next start
    if ((o.state === "sent" || o.state === "queued") && now - (o.sentAt ?? o.time) > KEEP_DELIVERED_MS) {
      expired = true;
      return false;
    }
    const m = users.find((u) => !used.includes(u.id) && matches(o, u));
    if (!m) return true;
    used.push(m.id);
    return false;
  });
  return { left, used, expired };
}

/** What a failed send means. Nothing left the phone = waiting; it may have arrived = unsure. */
export function failureOf(e: unknown): { state: "waiting" | "unsure" | "failed"; error?: string } {
  const msg = e instanceof Error ? e.message : String(e);
  const kind = (e as { kind?: unknown } | null)?.kind;
  // thrown before anything was written to the link (session.need, HcClient.call on a dead link, feed.choose)
  if (/^(not connected to herdr-core|hc connection is closed|not connected)$/.test(msg)) return { state: "waiting" };
  // the link dropped or the call timed out with the text on its way
  if (kind === "timeout" || kind === "closed") return { state: "unsure", error: msg };
  return { state: "failed", error: msg };
}

export const stale = (o: Out, now: number) => o.state === "waiting" && now - o.time > SEND_WINDOW_MS;

/** The outbox read back from the phone: bad rows and old ones out; one cut off mid-send is unsure. */
export function revive(list: unknown, now: number): Out[] {
  if (!Array.isArray(list)) return [];
  const out: Out[] = [];
  for (const o of list as Out[]) {
    if (!o || typeof o.id !== "string" || typeof o.text !== "string" || typeof o.time !== "number" || !STATES.includes(o.state)) continue;
    if (now - o.time > KEEP_MS) continue;
    if ((o.state === "sent" || o.state === "queued") && now - (o.sentAt ?? o.time) > KEEP_DELIVERED_MS) continue;
    out.push({ ...o, state: o.state === "sending" ? "unsure" : o.state, checking: undefined });
  }
  return out;
}
