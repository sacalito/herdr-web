// Ported from herdr-app src/ui/chat/store.ts at the 2026-12-22 send-now change (same API).
// herdr-web: storage is localStorage (./storage.ts, keys `herdr-web.chat.*`: prompts.<profile>.<address>, snippets,
// searching); the old per-address history move is left out (nothing to move here); the in-chat search state is kept
// across reloads.
// What the chat keeps per agent outside React, so it survives leaving the screen. Everything per agent is
// keyed by chatKey(profile id, address) (key.ts): attachment chips, the outbox (messages sent but not yet in
// the transcript, saved on the phone per host), the prompt history (last 50, saved on the phone) and the
// saved snippets (saved on the phone, shared by every agent).
import { useSyncExternalStore } from "react";
import type { ChatMessage, HerdrSession } from "../core/contract";
import { getJson, getJsonNow, setJson, setJsonNow } from "./storage"; // herdr-web: localStorage
import { chatKey, splitKey, type ChatKey } from "./key";
import { RETRY_MS, failureOf, holds, mayStillLand, nextOut, revive, settle, verdict, type Out, type OutState } from "./outbox-logic";
import { adoptOutboxes, readOutbox, writeOutbox, type SavedOutbox } from "./outbox-file";

export type { Out, OutState };

const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));
const EMPTY: never[] = [];

// ---------------------------------------------------------------------------------------------
// Attachment chips

export type Chip = { id: number; name: string; preview?: string; /** 0..1 while a large file goes up in pieces */ progress?: number; /** quoted path on the agent's machine, once sent */ path?: string; failed?: boolean };
const chips = new Map<ChatKey, Chip[]>();
let chipId = 0;
export const nextChipId = () => ++chipId;

export function setChips(key: ChatKey, update: (now: Chip[]) => Chip[]) {
  const next = update(chips.get(key) ?? EMPTY);
  if (next.length) chips.set(key, next);
  else chips.delete(key);
  emit();
}
export const useChips = (key: ChatKey): Chip[] => useSyncExternalStore(subscribe, () => chips.get(key) ?? EMPTY, () => EMPTY);

// ---------------------------------------------------------------------------------------------
// Outbox: a message shows as a bubble the moment it is sent, with its state, until the transcript has it.
// Saved on the phone (outbox-file.ts) before it goes and on every change; the rules are in outbox-logic.ts.

const outbox = new Map<ChatKey, Out[]>();
/** per agent: the transcript messages that already settled an entry (one message, one entry) */
const claimed = new Map<ChatKey, Set<string>>();
const loadedOutbox = new Set<string>();
/** a look at the transcript gives up after this (a read may wait 15 s on the machine for something new, twice) */
const READ_MS = 45_000;
let outId = 0;
const newOutId = () => `out-${Date.now().toString(36)}-${++outId}`;

const findOut = (key: ChatKey, id: string) => outbox.get(key)?.find((o) => o.id === id);

/** Writes one host's outbox to the phone. */
function saveOutbox(profileId: string) {
  const chats: SavedOutbox = {};
  for (const [key, list] of outbox) {
    const k = splitKey(key);
    if (k.profileId === profileId && list.length) chats[k.address] = list;
  }
  writeOutbox(profileId, chats);
}

function setOutList(key: ChatKey, list: Out[]) {
  if (list.length) outbox.set(key, list);
  else outbox.delete(key);
  saveOutbox(splitKey(key).profileId);
  emit();
}

const patchOut = (key: ChatKey, id: string, patch: Partial<Out>) => {
  const list = outbox.get(key);
  if (list?.some((o) => o.id === id)) setOutList(key, list.map((o) => (o.id === id ? { ...o, ...patch } : o)));
};

function claim(key: ChatKey, ids: string[]) {
  if (!ids.length) return;
  const set = claimed.get(key) ?? new Set<string>();
  for (const id of ids) set.add(id);
  claimed.set(key, set);
}

/** Reads one host's outbox from the phone, once per start. A message cut off mid-send comes back unsure. */
export function loadOutbox(profileId: string) {
  if (loadedOutbox.has(profileId)) return;
  loadedOutbox.add(profileId);
  takeIn(profileId, readOutbox(profileId));
}

/** herdr-web: apart from loadOutbox, since what a closed tab left behind comes in the same way (outbox-file.ts). */
function takeIn(profileId: string, chats: SavedOutbox) {
  const now = Date.now();
  const saved = Object.entries(chats);
  if (!saved.length) return;
  for (const [address, rows] of saved) {
    const list = revive(rows, now);
    if (!list.length) continue;
    const key = chatKey(profileId, address);
    const have = outbox.get(key) ?? [];
    outbox.set(key, [...list.filter((o) => !have.some((h) => h.id === o.id)), ...have]);
  }
  // written back at once: what was "sending" is "unsure" now, old rows are gone
  saveOutbox(profileId);
  emit();
}

export const outboxOf = (key: ChatKey): Out[] => outbox.get(key) ?? EMPTY;
export const useOutbox = (key: ChatKey): Out[] => useSyncExternalStore(subscribe, () => outboxOf(key), () => EMPTY);

export function dropOut(key: ChatKey, id: string) {
  const list = outbox.get(key);
  if (list?.some((o) => o.id === id)) setOutList(key, list.filter((o) => o.id !== id));
}

const connected = (session: HerdrSession) => session.state.kind === "connected";
const working = (session: HerdrSession, address: string) => session.world.agents.find((a) => a.address === address)?.status === "working";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads the transcript again: true once a read that began after this call did not have the entry; false = it settled
 * (reconcile) or was deleted meanwhile, null = the transcript could not be read.
 */
async function notThere(session: HerdrSession, key: ChatKey, id: string): Promise<boolean | null> {
  // a view of its own, watched while checking: it reads now and fast
  const feed = session.chat(splitKey(key).address);
  feed.watch(true);
  try {
    const began = Date.now();
    for (let i = 0; Date.now() - began < READ_MS; i++) {
      reconcile(key, feed.messages);
      const list = outbox.get(key) ?? [];
      const out = list.find((o) => o.id === id);
      if (!out) return false;
      // a second later: what just left the agent's queue is written by then
      if (!feed.loading && feed.freshAt >= began + 1_000) return true;
      // one that holds nobody gives way to a message written meanwhile
      if (!connected(session) || (!holds(out, Date.now()) && list.some((o) => holds(o, Date.now())))) return null;
      if (i % 12 === 0) void session.refresh().catch(() => {});
      await sleep(250);
    }
    return null;
  } finally {
    feed.close();
  }
}

/** Types one entry into its agent. False = it did not go (or is not known to): try or look again later. */
async function deliver(session: HerdrSession, key: ChatKey, out: Out): Promise<boolean> {
  const { address } = splitKey(key);
  const feed = session.chat(address);
  const again = !!out.lostAt;
  // saved as "sending" before it goes: killed now, it comes back unsure. Sent again = still looked for from the first time
  patchOut(key, out.id, { state: "sending", sentAt: again ? out.sentAt : Date.now(), after: again ? out.after : feed.messages.at(-1)?.id, error: undefined, asked: undefined, force: undefined, busy: undefined });
  try {
    // an agent in the middle of a turn takes it when the turn ends
    const busy = out.busy ?? working(session, address);
    let joined = false;
    if (out.viaPrompt && feed.prompt) await feed.choose(null, out.text);
    else joined = (await session.send(address, out.text)) === true;
    patchOut(key, out.id, { state: busy ? "queued" : "sent", lostAt: undefined, ...(joined ? { joined } : {}) });
    return true;
  } catch (e) {
    const { state, error } = failureOf(e);
    // nothing was typed this time, but it went out once before: it is looked for again before the next try
    if (state === "waiting") patchOut(key, out.id, again ? { state: "unsure" } : { state, error });
    else if (state === "unsure") patchOut(key, out.id, { state, lostAt: Date.now(), ...((e as { joined?: boolean }).joined ? { joined: true } : {}) });
    else patchOut(key, out.id, { state, error, lostAt: undefined });
    return state === "failed";
  } finally {
    feed.close();
  }
}

/** Looks for an unsure entry on the agent's screen, then in its transcript. False = not settled: look again later. */
async function check(session: HerdrSession, key: ChatKey, out: Out, tries: number): Promise<boolean> {
  const { address } = splitKey(key);
  // what counts is when the look began: the safe wait (RESEND_AFTER_MS) must be over by then
  const at = Date.now();
  const screen = await session.look(address).catch(() => null);
  const absent = await notThere(session, key, out.id);
  if (absent === false) return true;
  if (!screen || !absent) {
    // cannot be read, and it is too old to go by itself anyway: no use in trying on
    if (!connected(session) || holds(out, at) || tries < RETRY_MS.length) return false;
    patchOut(key, out.id, { ask: true });
    return true;
  }
  const feed = session.chat(address);
  const { messages, available } = feed;
  feed.close();
  const list = outbox.get(key) ?? [];
  switch (verdict(out, list, { ...screen, messages, available, claimed: claimed.get(key) ?? new Set(), working: working(session, address) }, at)) {
    case "queued":
      patchOut(key, out.id, { state: "queued", asked: undefined, lostAt: undefined });
      return true;
    case "send":
      return deliver(session, key, out);
    case "ask":
      patchOut(key, out.id, { ask: true, ...(out.asked ? { asked: undefined, force: true, error: "It may be there: check the terminal first." } : {}) });
      return true;
    default:
      return false;
  }
}

// Each agent's outbox is worked through one entry at a time, in the order written (nextOut): sent, or looked for when it
// may have arrived. What did not go is tried again on reconnect, when the app comes to the front, and after a while.
const running = new Set<ChatKey>();
const retries = new Map<ChatKey, { tries: number; timer?: ReturnType<typeof setTimeout> }>();
const sessions = new Map<string, { session: HerdrSession; off: () => void }>();

async function run(key: ChatKey) {
  if (running.has(key)) return;
  running.add(key);
  const retry = retries.get(key) ?? { tries: 0 };
  retries.set(key, retry);
  clearTimeout(retry.timer);
  try {
    for (;;) {
      const session = sessions.get(splitKey(key).profileId)?.session;
      const out = nextOut(outbox.get(key) ?? [], Date.now());
      if (!out) return void retries.delete(key);
      // the reconnect goes on from here
      if (!session || !connected(session)) {
        if (out.state === "sending") patchOut(key, out.id, { state: "waiting" });
        return;
      }
      const done = out.state === "unsure" ? await check(session, key, out, retry.tries) : await deliver(session, key, out);
      if (done) retry.tries = 0;
      else if (connected(session) && nextOut(outbox.get(key) ?? [], Date.now())?.id === out.id) {
        const wait = RETRY_MS[Math.min(retry.tries++, RETRY_MS.length - 1)]!;
        retry.timer = setTimeout(() => void run(key), wait);
        return;
      }
    }
  } finally {
    running.delete(key);
  }
}

/** What waits on this host goes now, what may have arrived is looked for now. */
function runAll(profileId: string) {
  for (const key of [...outbox.keys()])
    if (splitKey(key).profileId === profileId) {
      const retry = retries.get(key);
      if (retry) retry.tries = 0;
      void run(key);
    }
}

function watchSession(profileId: string, session: HerdrSession) {
  const had = sessions.get(profileId);
  if (had?.session === session) return;
  had?.off();
  let was = session.state.kind;
  const off = session.subscribe(() => {
    const now = session.state.kind;
    if (now === was) return;
    was = now;
    if (now === "connected") runAll(profileId);
    else if (now === "closed" && sessions.get(profileId)?.session === session) {
      sessions.get(profileId)?.off();
      sessions.delete(profileId);
    }
  });
  sessions.set(profileId, { session, off });
}

/** The host is there, a chat is on screen, the tab came to the front: its outbox is read from the phone and worked on. */
export function resumeOutbox(profileId: string, session: HerdrSession) {
  loadOutbox(profileId);
  watchSession(profileId, session);
  if (connected(session)) runAll(profileId);
  // herdr-web: what closed tabs left behind is this tab's now
  adoptOutboxes(profileId, (chats) => {
    takeIn(profileId, chats);
    if (connected(session)) runAll(profileId);
  });
}

/** hc may still type a message of this agent into its box (input-sync keeps out of it). */
export const boxInDoubt = (key: ChatKey) => !!outbox.get(key)?.some((o) => mayStillLand(o, Date.now()));

/**
 * Sends a message: it is in the outbox (on screen and saved on the phone) at once. Not connected = it waits.
 * busy = the agent is working (it will queue; read from the world when not given). words = what was typed,
 * when attachment paths follow it. viaPrompt = a menu was open as it was written.
 */
export async function sendMessage(session: HerdrSession, key: ChatKey, text: string, opts: { busy?: boolean; viaPrompt?: boolean; words?: string } = {}) {
  const { profileId } = splitKey(key);
  loadOutbox(profileId);
  watchSession(profileId, session);
  const now = Date.now();
  const list = outbox.get(key) ?? [];
  // the agent gets them in the order they were written
  const behind = list.some((o) => holds(o, now));
  setOutList(key, [...list, { id: newOutId(), text, words: opts.words, time: now, state: connected(session) && !behind ? "sending" : "waiting", viaPrompt: opts.viaPrompt || undefined, busy: opts.busy }]);
  remember(key, text);
  await run(key);
}

/**
 * Retry (failed), Send again (unsure), Send now (waiting for longer than 10 minutes). One that may have
 * arrived is looked for first and only sent when it is not there.
 */
export async function retryOut(session: HerdrSession, key: ChatKey, id: string) {
  const out = findOut(key, id);
  if (!out || holds(out, Date.now())) return;
  watchSession(splitKey(key).profileId, session);
  // asked for now: a new 10 minutes if it has to wait for the connection
  const next: Partial<Out> = out.state === "waiting" || out.force ? { state: "waiting", lostAt: undefined, force: undefined } : { state: "unsure", asked: true };
  patchOut(key, id, { ...next, ask: undefined, error: undefined, time: Date.now() });
  await run(key);
}

/** Drops outbox entries the transcript now has: a user message with the same full text, written after it went out. */
export function reconcile(key: ChatKey, messages: ChatMessage[]) {
  const list = outbox.get(key);
  if (!list?.length) return;
  const { left, used, expired } = settle(list, messages, claimed.get(key) ?? new Set());
  if (!used.length && !expired) return;
  if (used.length) claim(key, used);
  setOutList(key, left);
}

// ---------------------------------------------------------------------------------------------
// Prompt history (per agent) and snippets, kept on the phone

const HISTORY_MAX = 50;
const history = new Map<ChatKey, string[]>();
const loadedHistory = new Set<ChatKey>();
const safe = (s: string) => s.replace(/[^\w.-]/g, "_");
const historyKey = (key: ChatKey) => {
  const { profileId, address } = splitKey(key);
  return `sacherd.prompts.${safe(profileId)}.${safe(address)}`;
};
function remember(key: ChatKey, text: string) {
  const body = text.trim();
  if (!body || body.startsWith("/")) return;
  const list = [body, ...(history.get(key) ?? []).filter((x) => x !== body)].slice(0, HISTORY_MAX);
  history.set(key, list);
  emit();
  setJson(historyKey(key), list).catch(() => {});
}

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

export function loadHistory(key: ChatKey) {
  if (loadedHistory.has(key)) return;
  loadedHistory.add(key);
  // herdr-web: no old per-address list to move
  void (async () => {
    const saved = asList(await getJson<unknown>(historyKey(key), []));
    const now = history.get(key) ?? [];
    history.set(key, [...new Set([...now, ...saved])].slice(0, HISTORY_MAX));
    emit();
  })();
}
export const useHistory = (key: ChatKey): string[] => useSyncExternalStore(subscribe, () => history.get(key) ?? EMPTY, () => EMPTY);

const SNIPPETS_KEY = "sacherd.snippets";
let snippets: string[] = [];
let snippetsLoaded = false;
export function loadSnippets() {
  if (snippetsLoaded) return;
  snippetsLoaded = true;
  getJson<string[]>(SNIPPETS_KEY, []).then((saved) => {
    snippets = [...snippets, ...saved.filter((x) => !snippets.includes(x))];
    emit();
  });
}
export function saveSnippet(text: string) {
  const body = text.trim();
  if (!body || snippets.includes(body)) return;
  snippets = [body, ...snippets];
  emit();
  setJson(SNIPPETS_KEY, snippets).catch(() => {});
}
export function removeSnippet(text: string) {
  snippets = snippets.filter((x) => x !== text);
  emit();
  setJson(SNIPPETS_KEY, snippets).catch(() => {});
}
export const useSnippets = (): string[] => useSyncExternalStore(subscribe, () => snippets, () => EMPTY);

// ---------------------------------------------------------------------------------------------
// Things one part of the chat asks another to show: the image viewer, the in-chat search

let image: string | null = null;
export function openImage(uri: string) {
  image = uri;
  emit();
}
export function closeImage() {
  image = null;
  emit();
}
export const useOpenImage = () => useSyncExternalStore(subscribe, () => image, () => null);

// herdr-web: kept in localStorage (`herdr-web.chat.searching`), so a reload keeps the search bar open
const SEARCHING_KEY = "searching";
const searching = new Set<ChatKey>(asList(getJsonNow<unknown>(SEARCHING_KEY, [])) as ChatKey[]);
export function setSearching(key: ChatKey, on: boolean) {
  if (on === searching.has(key)) return;
  if (on) searching.add(key);
  else searching.delete(key);
  setJsonNow(SEARCHING_KEY, [...searching]);
  emit();
}
export const useSearching = (key: ChatKey) => useSyncExternalStore(subscribe, () => searching.has(key), () => false);
