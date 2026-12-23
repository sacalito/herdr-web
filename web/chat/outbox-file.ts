// Ported from herdr-app src/ui/chat/outbox-file.ts at the 2026-12-22 send-now change (same API; herdr-web: adoptOutboxes added).
// The outbox, one entry per host and browser tab: written before each send and on every change, so a message survives
// a reload.
// herdr-web: localStorage `herdr-web.chat.outbox.<profile id>.<tab>`. Every tab of the browser shares localStorage and
// sends by itself what waits, so each entry belongs to one tab: a tab reads and writes only its own, and takes over
// another's (adoptOutboxes) only once nobody sends from it any more:
// - each tab holds a Web Lock for as long as it lives; once it is gone the browser passes the lock on, and the first tab
//   on screen to get it takes the outbox (a reloaded tab gets its own back, not one in the background);
// - no Web Locks (plain http): a reload finds its own again through sessionStorage; another tab's is taken only when
//   all in it is older than SEND_WINDOW_MS, which no tab sends by itself (outbox-logic.ts).
import { SEND_WINDOW_MS, type Out } from "./outbox-logic";
import { PREFIX } from "./storage";

/** terminal address -> its outbox, oldest first */
export type SavedOutbox = Record<string, Out[]>;

const VERSION = 1;
const TAB_KEY = `${PREFIX}outbox-tab`;
const locks: LockManager | undefined = globalThis.navigator?.locks;
const lockOf = (tab: string) => `${TAB_KEY}.${tab}`;
const TAB = (locks ? null : ownTab()) ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
// asked for before anything is saved under this tab's name, and never given back
locks?.request(lockOf(TAB), () => new Promise<never>(() => {})).catch(() => {});
// back from the browser's page cache: this tab may have counted as gone meanwhile
globalThis.window?.addEventListener?.("pageshow", (e) => e.persisted && location.reload());

/** No Web Locks: this tab's name from before a reload. Taken out while the page lives: a duplicated tab copies sessionStorage. */
function ownTab(): string | null {
  try {
    const tab = sessionStorage.getItem(TAB_KEY);
    sessionStorage.removeItem(TAB_KEY);
    window.addEventListener("pagehide", () => sessionStorage.setItem(TAB_KEY, TAB));
    return tab;
  } catch {
    return null;
  }
}

const safe = (id: string) => id.replace(/[^\w.-]+/g, "_");
/** `?mock`: the demo's messages never mix with the real ones (it has the same profile id) */
const demo = !!globalThis.location?.search && new URLSearchParams(location.search).has("mock");
const base = (profileId: string) => `${PREFIX}outbox.${demo ? "mock" : safe(profileId)}`;
const webKey = (profileId: string) => `${base(profileId)}.${TAB}`;

function read(key: string): SavedOutbox {
  try {
    const raw = globalThis.localStorage?.getItem(key) ?? null;
    if (!raw) return {};
    const data = JSON.parse(raw) as { v?: number; chats?: SavedOutbox };
    return data?.v === VERSION && data.chats && typeof data.chats === "object" ? data.chats : {};
  } catch {
    return {};
  }
}

export const readOutbox = (profileId: string): SavedOutbox => read(webKey(profileId));

export function writeOutbox(profileId: string, chats: SavedOutbox): void {
  const empty = Object.keys(chats).length === 0;
  try {
    if (empty) globalThis.localStorage?.removeItem(webKey(profileId));
    else globalThis.localStorage?.setItem(webKey(profileId), JSON.stringify({ v: VERSION, chats }));
  } catch {}
}

/** other tabs' outboxes this one is in line for */
const inLine = new Set<string>();

/**
 * What closed tabs left behind (and the one outbox all tabs shared before 2026-12-22): `take` gets each once, now or
 * when its tab goes. `take` saves it under this tab before the old one is removed, so none is lost in between.
 */
export function adoptOutboxes(profileId: string, take: (chats: SavedOutbox) => void): void {
  const shared = base(profileId);
  const move = (key: string, chats: SavedOutbox) => {
    if (Object.keys(chats).length) take(chats);
    localStorage.removeItem(key);
  };
  try {
    for (const key of Object.keys(localStorage)) {
      if ((key !== shared && !key.startsWith(`${shared}.`)) || key === webKey(profileId) || inLine.has(key)) continue;
      if (locks) {
        inLine.add(key);
        const done = () => void inLine.delete(key);
        // in the background: left for a tab on screen (this one looks again when it comes to the front)
        locks.request(lockOf(key.slice(shared.length + 1)), () => void (document.visibilityState === "visible" && move(key, read(key)))).then(done, done);
        continue;
      }
      const chats = read(key);
      if (Object.values(chats).flat().some((o) => Date.now() - (o?.time ?? 0) <= SEND_WINDOW_MS)) continue;
      // a tap its tab still had to act on is asked for again here
      move(key, Object.fromEntries(Object.entries(chats).map(([a, list]) => [a, list.map((o) => ({ ...o, asked: undefined }))])));
    }
  } catch {}
}

/** A host deleted: its outbox goes with it. */
export const deleteOutbox = (profileId: string) => writeOutbox(profileId, {});
