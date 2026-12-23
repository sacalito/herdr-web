// Ported from herdr-app src/ui/chat/input-sync.ts at the 2026-12-22 send-now change (herdr-web: import paths only).
// The chat's draft and the agent's input box in the terminal, kept the same both ways (Claude Code, while the
// chat is on screen):
// - chat -> terminal: what is typed in the message box goes into the agent's box 400 ms after the last key
//   (session.typeInto: the box is read fresh, changed, and seen to hold it), one write at a time, connected only.
// - terminal -> chat: what the box holds (feed.typed, its live screen) becomes the draft, but only over a draft the box
//   is known to have held as it is (fromBox, src/core/input.ts): words the box never had are never overwritten.
// The mirror is a convenience, the message is not: in doubt nothing is typed and the draft stays.
// Sending a message or "Send now" empties the box (session.boxTaken): that is not the person clearing it, and the
// draft goes back in after it.
import { useEffect } from "react";
import { fromBox, sameInput, typable } from "../core";
import type { ChatFeed, HerdrSession } from "../core/contract";
import { getDraft, setDraft } from "./drafts";
import type { ChatKey } from "./key";
import { boxInDoubt } from "./store";

const PUSH_AFTER_MS = 400;
/** the message box was typed in this recently: the screen does not overwrite it */
const LOCAL_WINS_MS = 1_500;

type Sync = {
  session: HerdrSession;
  feed: ChatFeed;
  address: string;
  /** the last text the draft and the box were both known to hold */
  synced: string;
  /** the live screen has shown `synced` since (it may be behind our own write) */
  shown: boolean;
  /** the box was seen at least once since the chat opened */
  seen: boolean;
  /** session.boxTaken as last looked at */
  taken: number;
  localAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  writing: boolean;
  /** a draft changed while a write was on its way: pushed after it */
  again: boolean;
};
const syncs = new Map<ChatKey, Sync>();
/** `synced` of the chats left, for when they are opened again */
const left = new Map<ChatKey, string>();

const takenOf = (s: Sync) => s.session.boxTaken?.(s.address) ?? 0;

function pushSoon(key: ChatKey, s: Sync) {
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => void push(key), PUSH_AFTER_MS);
}

async function push(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  s.timer = null;
  if (s.writing) {
    s.again = true;
    return;
  }
  // spaces at the end cannot be seen on screen: they go with the next word
  const next = getDraft(key).trimEnd();
  // the box is not on screen (a question is open, a folded paste in it), or a message may still land in it
  if (s.session.state.kind !== "connected" || typeof s.feed.typed !== "string" || !s.session.typeInto || !typable(next) || boxInDoubt(key)) return;
  if (s.shown && next === s.synced) return;
  s.writing = true;
  const taken = takenOf(s);
  try {
    await s.session.typeInto(s.address, next, s.synced);
    if (taken === takenOf(s)) Object.assign(s, { synced: next, shown: false });
  } catch {
    // what the box holds is not known: the draft stays, the next key reads the box again
  } finally {
    s.writing = false;
    if (s.again) {
      s.again = false;
      void push(key);
    } else pull(key);
  }
}

/** The message box was typed in (not a programmatic change): the box in the terminal follows. */
export function draftTyped(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  s.localAt = Date.now();
  pushSoon(key, s);
}

/** A message is being sent: no pending write (session.send deals with what the box holds). */
export function draftSent(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.again = false;
}

/** The screen changed: what was typed in the terminal becomes the draft. */
function pull(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  if (s.taken !== takenOf(s)) {
    // the app emptied the box: the draft is not in it any more, and goes back
    Object.assign(s, { taken: takenOf(s), synced: "", shown: true });
    if (getDraft(key)) pushSoon(key, s);
  }
  const box = s.feed.typed;
  if (box === undefined || box === null) return;
  const first = !s.seen;
  s.seen = true;
  if (sameInput(box, s.synced)) s.shown = true;
  if (s.writing || s.timer || Date.now() - s.localAt < LOCAL_WINS_MS) return;
  const draft = getDraft(key);
  const to = fromBox(box, draft, s.synced, s.shown, first);
  if (to === "same") Object.assign(s, { synced: draft.trimEnd(), shown: true });
  else if (to === "take") {
    s.synced = box;
    setDraft(key, box);
  }
}

/** Keeps this chat's draft and the agent's box together until the returned function is called. */
export function startSync(session: HerdrSession, feed: ChatFeed, address: string, key: ChatKey): () => void {
  const s: Sync = { session, feed, address, synced: left.get(key) ?? "", shown: true, seen: false, taken: session.boxTaken?.(address) ?? 0, localAt: 0, timer: null, writing: false, again: false };
  syncs.set(key, s);
  const off = feed.subscribe(() => pull(key));
  pull(key);
  return () => {
    off();
    if (s.timer) clearTimeout(s.timer);
    left.set(key, s.synced);
    if (syncs.get(key) === s) syncs.delete(key);
  };
}

/** For the composer: the sync runs while it is on screen. */
export function useInputSync(session: HerdrSession, feed: ChatFeed, address: string, key: ChatKey) {
  useEffect(() => startSync(session, feed, address, key), [session, feed, address, key]);
}
