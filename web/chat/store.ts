// Ported from herdr-app src/ui/chat/store.ts at 5772389 (same API). herdr-web: storage is localStorage
// (./storage.ts, keys `herdr-web.chat.*`: prompts.<profile>.<address>, snippets, searching); the old per-address
// history move is left out (nothing to move here); the in-chat search state is kept across reloads.
// What the chat keeps per agent outside React, so it survives leaving the screen. Everything per agent is
// keyed by chatKey(profile id, address) (key.ts): attachment chips, the outbox (messages sent but not yet in
// the transcript, saved on the phone per host), the prompt history (last 50, saved on the phone) and the
// saved snippets (saved on the phone, shared by every agent).
import { useSyncExternalStore } from "react";
import type { ChatFeed, ChatMessage, HerdrSession } from "../core/contract";
import { getJson, getJsonNow, setJson, setJsonNow } from "./storage"; // herdr-web: localStorage
import { chatKey, splitKey, type ChatKey } from "./key";
import { failureOf, matches, revive, settle, stale, type Out, type OutState } from "./outbox-logic";
import { readOutbox, writeOutbox, type SavedOutbox } from "./outbox-file";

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
/** entries being sent or checked right now */
const inFlight = new Set<string>();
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
  const now = Date.now();
  const saved = Object.entries(readOutbox(profileId));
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

export const useOutbox = (key: ChatKey): Out[] => useSyncExternalStore(subscribe, () => outbox.get(key) ?? EMPTY, () => EMPTY);

export function dropOut(key: ChatKey, id: string) {
  const list = outbox.get(key);
  if (list?.some((o) => o.id === id)) setOutList(key, list.filter((o) => o.id !== id));
}

const connected = (session: HerdrSession) => session.state.kind === "connected";
const working = (session: HerdrSession, address: string) => session.world.agents.find((a) => a.address === address)?.status === "working";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Reads the transcript again and looks for this entry in it. Resolves the message's id when it is there,
 * false when a fresh read does not have it, "gone" when the entry left the outbox meanwhile (the chat on
 * screen settled it), null when the transcript could not be read.
 */
async function landed(session: HerdrSession, key: ChatKey, id: string): Promise<string | false | "gone" | null> {
  const { address } = splitKey(key);
  // a view of its own, watched while checking: it reads now and fast
  const feed = session.chat(address);
  feed.watch(true);
  try {
    void session.refresh().catch(() => {});
    const began = Date.now();
    let again = false;
    for (;;) {
      const out = findOut(key, id);
      if (!out) return "gone";
      const taken = claimed.get(key);
      const m = feed.messages.find((x) => !taken?.has(x.id) && matches(out, x));
      if (m) return m.id;
      const waited = Date.now() - began;
      if (waited >= 4_000 && !feed.loading && !feed.readError) return false;
      if (waited >= 10_000) return null;
      // a read that was already on its way when we asked may have started before the text landed
      if (waited >= 1_500 && !again) {
        again = true;
        void session.refresh().catch(() => {});
      }
      await sleep(250);
    }
  } finally {
    feed.close();
  }
}

/**
 * Sends one entry of the outbox: checks the transcript first when it may already be there (out.check),
 * then pastes it. `via`: the chat's feed, when a menu was open as it was written (feed.choose).
 */
async function push(session: HerdrSession, key: ChatKey, id: string, opts: { via?: ChatFeed; busy?: boolean } = {}) {
  const first = findOut(key, id);
  if (!first || inFlight.has(id)) return;
  const { profileId, address } = splitKey(key);
  if (!connected(session)) {
    patchOut(key, id, { state: "waiting", checking: undefined });
    watchSession(profileId, session);
    return;
  }
  inFlight.add(id);
  try {
    if (first.check) {
      patchOut(key, id, { checking: true, error: undefined });
      const there = await landed(session, key, id);
      if (there === "gone") return;
      if (there === null) return patchOut(key, id, { checking: undefined, error: "Could not read the chat to check. Try again." });
      if (there) {
        // it did arrive: the transcript's message takes its place
        claim(key, [there]);
        return dropOut(key, id);
      }
      // a busy agent writes a queued message to the transcript only when its turn ends: not there proves
      // nothing yet. The person looks at the terminal; the next tap sends without asking the transcript.
      if (first.state === "unsure" && working(session, address)) return patchOut(key, id, { checking: undefined, force: true, error: "The agent is busy: it may be queued. Check the terminal first." });
      patchOut(key, id, { checking: undefined, check: undefined });
    }
    const out = findOut(key, id);
    if (!out) return;
    const busy = opts.busy ?? working(session, address);
    let joined = false;
    // saved as "sending" before it goes: killed now, it comes back unsure
    patchOut(key, id, { state: "sending", sentAt: Date.now(), error: undefined, force: undefined });
    try {
      if (opts.via && out.viaPrompt) await opts.via.choose(null, out.text);
      else joined = (await session.send(address, out.text)) === true;
      // an agent in the middle of a turn takes it when the turn ends
      patchOut(key, id, { state: busy ? "queued" : "sent", ...(joined ? { joined: true } : {}) });
    } catch (e) {
      const f = failureOf(e);
      // unsure: a second try must look at the transcript first
      patchOut(key, id, { state: f.state, error: f.state === "failed" ? f.error : undefined, check: f.state === "unsure" || undefined });
      if (f.state === "waiting") watchSession(profileId, session);
    }
  } finally {
    inFlight.delete(id);
  }
}

// Waiting messages go out when their host is connected again, oldest first, if younger than 10 minutes.
const watched = new Map<string, { session: HerdrSession; off: () => void }>();
const flushing = new Set<string>();

function watchSession(profileId: string, session: HerdrSession) {
  const had = watched.get(profileId);
  if (had?.session === session) return;
  had?.off();
  let was = session.state.kind;
  const off = session.subscribe(() => {
    const now = session.state.kind;
    if (now === was) return;
    was = now;
    if (now === "connected") void flushOutbox(profileId, session);
    else if (now === "closed" && watched.get(profileId)?.session === session) {
      watched.get(profileId)?.off();
      watched.delete(profileId);
    }
  });
  watched.set(profileId, { session, off });
}

async function flushOutbox(profileId: string, session: HerdrSession) {
  if (flushing.has(profileId)) return;
  flushing.add(profileId);
  const tried = new Set<string>();
  try {
    while (connected(session)) {
      const now = Date.now();
      let next: { key: ChatKey; out: Out } | null = null;
      for (const [key, list] of outbox) {
        if (splitKey(key).profileId !== profileId) continue;
        for (const o of list) if (o.state === "waiting" && !stale(o, now) && !tried.has(o.id) && (!next || o.time < next.out.time)) next = { key, out: o };
      }
      if (!next) return;
      tried.add(next.out.id);
      await push(session, next.key, next.out.id);
      // the link went again: the rest waits for the next reconnect
      if (findOut(next.key, next.out.id)?.state === "waiting") return;
    }
  } finally {
    flushing.delete(profileId);
  }
}

/** A chat on screen: its host's outbox is read from the phone, and what waits goes out once connected. */
export function resumeOutbox(profileId: string, session: HerdrSession) {
  loadOutbox(profileId);
  watchSession(profileId, session);
  if (connected(session)) void flushOutbox(profileId, session);
}

/**
 * Sends a message: it is in the outbox (on screen and saved on the phone) at once. Not connected = it waits.
 * busy = the agent is working (it will queue; read from the world when not given). words = what was typed,
 * when attachment paths follow it.
 */
export function sendMessage(session: HerdrSession, feed: ChatFeed, key: ChatKey, text: string, opts: { busy?: boolean; viaPrompt?: boolean; words?: string } = {}) {
  const { profileId } = splitKey(key);
  loadOutbox(profileId);
  watchSession(profileId, session);
  const now = Date.now();
  const list = outbox.get(key) ?? [];
  // older ones still waiting go first: the agent gets them in the order they were written
  const behind = list.some((o) => o.state === "waiting" && !stale(o, now));
  const out: Out = { id: newOutId(), text, words: opts.words, time: now, state: connected(session) && !behind ? "sending" : "waiting", viaPrompt: opts.viaPrompt || undefined };
  setOutList(key, [...list, out]);
  remember(key, text);
  if (out.state === "waiting") return connected(session) ? flushOutbox(profileId, session) : Promise.resolve();
  return push(session, key, out.id, { via: feed, busy: opts.busy });
}

/**
 * Retry (failed), Send again (unsure), Send now (waiting for longer than 10 minutes). One that may have
 * arrived is looked for in the transcript first and only sent when it is not there.
 */
export function retryOut(session: HerdrSession, key: ChatKey, id: string) {
  const out = findOut(key, id);
  if (!out || inFlight.has(id) || out.state === "sending") return;
  const check = (out.state === "failed" || out.state === "unsure" || !!out.check) && !out.force;
  // asked for now: a new 10 minutes if it has to wait for the connection
  patchOut(key, id, { check: check || undefined, error: undefined, time: Date.now() });
  return push(session, key, id);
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
