// Ported from herdr-app src/ui/chat/outbox-logic.ts at the 2026-12-22 send-now change (herdr-web: import path only).
// The outbox's rules, apart from React and the phone's storage (tested in tools/core/outbox.test.ts).
// A message is in the outbox from the moment it is sent until the agent's transcript has it. There is no
// message id on the way (terminal.send pastes text), so reading the transcript is the only dedupe.
import type { ChatMessage } from "../core/contract";
import { parseQueued, squash } from "../core/prompt";

/**
 * - waiting: nothing of it was typed (no connection, the agent's box is taken); goes out by itself if younger than SEND_WINDOW_MS
 * - sending: on its way
 * - queued: delivered while the agent worked; it takes it when the turn ends
 * - sent: delivered, not in the transcript yet
 * - failed: the agent's machine said no (nothing was typed)
 * - unsure: the app stopped, or the link did, after it went out: it may have arrived. Settles by itself (verdict);
 *   `ask` = it could not, the person decides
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
  /** unsure: when that was known (ms). Nothing more of it left the phone after this */
  lostAt?: number;
  /** the newest transcript message when it first went out: still there = still the same conversation */
  after?: string;
  /** unsure: the person decides */
  ask?: boolean;
  /** Retry / Send again was tapped: it goes once a look says it is not there */
  asked?: boolean;
  /** the person was told the look cannot tell: the next tap sends without it */
  force?: boolean;
  /** the agent was working when it was written (first try only) */
  busy?: boolean;
};

/** A waiting message older than this is never sent by itself: it asks "Send now / Delete". */
export const SEND_WINDOW_MS = 10 * 60_000;
/**
 * One that may have arrived is only sent again this long after its link was gone. hc types what it got even when the
 * phone is gone: after ~3 s of quiet, or 60 s at most when a person's draft is in the box. Past that it is in the
 * transcript, in Claude Code's queue (on its screen), or it never reached hc.
 */
export const RESEND_AFTER_MS = 90_000;
/** Waits between looks and tries while the host is connected, in ms (the last one repeats). */
export const RETRY_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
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

/** What a failed send means. Nothing was typed = waiting; it may have arrived = unsure. */
export function failureOf(e: unknown): { state: "waiting" | "unsure" | "failed"; error?: string } {
  const msg = e instanceof Error ? e.message : String(e);
  const kind = (e as { kind?: unknown } | null)?.kind;
  // thrown before anything was written to the link (session.need, HcClient.call on a dead link, feed.choose)
  if (kind === "unsent" || /^(not connected to herdr-core|hc connection is closed|not connected)$/.test(msg)) return { state: "waiting" };
  // the agent's box is not on screen, or could not be emptied: nothing was typed on top of it
  if (kind === "box") return { state: "waiting", error: msg };
  // the link dropped or the call timed out with the text on its way
  if (kind === "timeout" || kind === "closed") return { state: "unsure", error: msg };
  return { state: "failed", error: msg };
}

export const stale = (o: Out, now: number) => o.state === "waiting" && now - o.time > SEND_WINDOW_MS;

/** A slash command moves or rewrites the transcript: not being there says nothing. */
const isCommand = (o: Out) => /^\s*\//.test(o.text);

/** It goes or settles by itself soon: what was written after it waits its turn. One that asks the person holds nobody. */
export const holds = (o: Out, now: number) =>
  o.state === "sending" || (o.state === "waiting" && !stale(o, now)) || (o.state === "unsure" && !o.ask && (!!o.asked || (!isCommand(o) && now - o.time <= SEND_WINDOW_MS)));

/** The entry the outbox deals with next, in the order written; those that hold nobody (an old one, a command) come last. */
export const nextOut = (list: Out[], now: number): Out | undefined => list.find((o) => holds(o, now)) ?? list.find((o) => o.state === "unsure" && !o.ask);

/** hc may still type this one into the agent's box: nothing else goes in there meanwhile (input-sync). */
export const mayStillLand = (o: Out, now: number) => o.state === "unsure" && now < (o.lostAt ?? 0) + RESEND_AFTER_MS;

/** The agent's screen, then its transcript read after it (a queued message leaves the screen for the transcript). */
export type Look = { text: string; box?: string | null; messages: ChatMessage[]; available: boolean; /** ids of messages that are other entries */ claimed: ReadonlySet<string>; working: boolean };

/** Is this row of the agent's queue the entry? A long one ends in "…". */
function isQueued(o: Out, row: string): boolean {
  const have = squash(row.replace(/\[Image #\d+\]/g, " "));
  const words = squash(o.words ?? "");
  if (!have) return o.words === "" && !!row;
  return have === squash(o.text) || (!!words && have.startsWith(words)) || (/.…$/.test(have) && squash(o.text).startsWith(have.slice(0, -1)));
}

/**
 * An unsure entry that `look` did not find in the transcript:
 * - queued: it is in the agent's queue
 * - later: too early to say, or this look cannot tell; look again
 * - send: it never arrived, it goes (again)
 * - ask: nothing here can tell, the person decides
 * Sent again only when every place it could be in was seen without it. Never by itself for a slash command or one older
 * than SEND_WINDOW_MS.
 */
export function verdict(out: Out, list: Out[], look: Look, now: number): "queued" | "later" | "send" | "ask" {
  // rows of the queue that are not one of the others
  const rows = parseQueued(look.text);
  for (const o of list) {
    const at = o.id !== out.id && (o.state === "queued" || o.state === "sent") ? rows.findIndex((r) => isQueued(o, r)) : -1;
    if (at >= 0) rows.splice(at, 1);
  }
  if (rows.some((r) => isQueued(out, r))) return "queued";
  if (mayStillLand(out, now)) return "later";
  // a question covers the box and the queue, or an unknown message is queued: both pass
  const hidden = look.box === null || rows.length > 0;
  // the person looked and wants it sent: only what they may not know of still holds it
  if (out.asked) return hidden || (look.box === undefined && look.working) ? "ask" : "send";
  if (isCommand(out) || now - out.time > SEND_WINDOW_MS) return "ask";
  // not Claude Code: neither its box nor its queue can be read
  if (look.box === undefined || !look.available) return "ask";
  const from = out.after ? look.messages.findIndex((m) => m.id === out.after) : -1;
  // another conversation than the one it went to (/clear, /resume)
  if (out.after ? from < 0 : look.messages.length > 0) return "ask";
  // a message nobody here accounts for came in since: it may be this one, rewritten, joined or on another clock
  if (look.messages.slice(from + 1).some((m) => m.role === "user" && !look.claimed.has(m.id))) return "ask";
  return hidden ? "later" : "send";
}

/** The outbox read back from the phone: bad rows and old ones out; one cut off mid-send is unsure. */
export function revive(list: unknown, now: number): Out[] {
  if (!Array.isArray(list)) return [];
  const out: Out[] = [];
  for (const o of list as Out[]) {
    if (!o || typeof o.id !== "string" || typeof o.text !== "string" || typeof o.time !== "number" || !STATES.includes(o.state)) continue;
    if (now - o.time > KEEP_MS) continue;
    if ((o.state === "sent" || o.state === "queued") && now - (o.sentAt ?? o.time) > KEEP_DELIVERED_MS) continue;
    // the app was stopped with it on its way: its link went with it, some time before now
    out.push(o.state === "sending" ? { ...o, state: "unsure", lostAt: now } : o.state === "unsure" && !o.lostAt ? { ...o, lostAt: now } : o);
  }
  return out;
}
