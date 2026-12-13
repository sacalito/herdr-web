// Ported from herdr-app src/ui/chat/input-sync.ts at 5772389 (herdr-web: import paths only).
// The chat's draft and the agent's input box in the terminal, kept the same both ways (Claude Code, while the
// chat is on screen):
// - chat -> terminal: what is typed in the message box goes into the agent's box 400 ms after the last key
//   (session.typeInto: keys through a short attach, src/core/input.ts), only while its box is seen on screen.
// - terminal -> chat: what the box holds (feed.typed, its live screen) becomes the draft, unless the message box
//   was typed in during the last 1.5 s or a write is on its way. Whoever typed last wins.
// Sending a message: session.send presses Enter when the box already holds it, else clears it first.
import { useEffect } from "react";
import { inputEdit, sameInput, typable } from "../core";
import type { ChatFeed, HerdrSession } from "../core/contract";
import { getDraft, setDraft } from "./drafts";
import type { ChatKey } from "./key";

const PUSH_AFTER_MS = 400;
/** the message box was typed in this recently: the screen does not overwrite it */
const LOCAL_WINS_MS = 1_500;

type Sync = {
  session: HerdrSession;
  feed: ChatFeed;
  address: string;
  /** what this phone last put into the box (or took from it) */
  synced: string;
  /** the box was seen at least once since the chat opened */
  seen: boolean;
  localAt: number;
  timer: ReturnType<typeof setTimeout> | null;
  writing: boolean;
  /** a draft changed while a write was on its way: pushed after it */
  again: boolean;
};
const syncs = new Map<ChatKey, Sync>();

async function push(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  s.timer = null;
  if (s.writing) {
    s.again = true;
    return;
  }
  const next = getDraft(key);
  const box = s.feed.typed;
  // the box is not on screen (a question is open, a folded paste in it): nothing typed blind
  if (box === undefined || box === null || !s.session.typeInto || !typable(next)) return;
  // what the box holds: ours when the screen agrees, else what was typed there since
  const cur = sameInput(box, s.synced) ? s.synced : box;
  if (cur === next) return;
  s.writing = true;
  try {
    await s.session.typeInto(s.address, inputEdit(cur, next));
    s.synced = next;
  } catch {
    // the next key or screen change tries again
  } finally {
    s.writing = false;
    if (s.again) {
      s.again = false;
      void push(key);
    }
  }
}

/** The message box was typed in (not a programmatic change): the box in the terminal follows. */
export function draftTyped(key: ChatKey) {
  const s = syncs.get(key);
  if (!s) return;
  s.localAt = Date.now();
  if (s.timer) clearTimeout(s.timer);
  s.timer = setTimeout(() => void push(key), PUSH_AFTER_MS);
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
  const box = s?.feed.typed;
  if (!s || box === undefined || box === null) return;
  const first = !s.seen;
  s.seen = true;
  if (s.writing || s.timer || Date.now() - s.localAt < LOCAL_WINS_MS) return;
  const draft = getDraft(key);
  if (sameInput(box, draft)) {
    s.synced = draft;
    return;
  }
  // the chat just opened on a draft while the box is empty: the draft stays (it goes over at the next key)
  if (first && !box.trim()) {
    s.synced = "";
    return;
  }
  if (sameInput(box, s.synced) && !first) return;
  s.synced = box;
  setDraft(key, box);
}

/** For the composer: keeps this chat's draft and the agent's box together while it is on screen. */
export function useInputSync(session: HerdrSession, feed: ChatFeed, address: string, key: ChatKey) {
  useEffect(() => {
    const s: Sync = { session, feed, address, synced: "", seen: false, localAt: 0, timer: null, writing: false, again: false };
    syncs.set(key, s);
    const off = feed.subscribe(() => pull(key));
    pull(key);
    return () => {
      off();
      if (s.timer) clearTimeout(s.timer);
      if (syncs.get(key) === s) syncs.delete(key);
    };
  }, [session, feed, address, key]);
}
