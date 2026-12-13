// herdr-web version of herdr-app src/ui/chat-copies.ts + snapshots.ts: local-first chat, kept in IndexedDB
// (db `herdr-web-chats`, stores `chats` = one ChatCopy per terminal address, `snapshots` = the session snapshot).
// The core's ChatStore is SYNCHRONOUS, so every copy is read into a Map once at boot (loadChatCopies, before
// createSession) and writes go to IndexedDB in the background (batched, 300 ms). Never leaves the browser.
// A copy not written for 30 days is dropped at boot; a snapshot older than 14 days is not painted.
import type { ChatCopy, ChatStore } from "../core";
import type { SessionSnapshot } from "../core/contract";

const DB = "herdr-web-chats";
const CHATS = "chats";
const SNAPSHOTS = "snapshots";
const CHAT_MAX_AGE_MS = 30 * 24 * 3600_000;
const SNAPSHOT_MAX_AGE_MS = 14 * 24 * 3600_000;
/** an inline image this long (base64 chars) is left out of a chat copy: it shows as "Image" */
const CHAT_MAX_INLINE = 200_000;
/** ... and out of the snapshot (fetched again when the chat opens) */
const SNAPSHOT_MAX_INLINE = 24_000;
const WRITE_AFTER_MS = 300;

let dbPromise: Promise<IDBDatabase | null> | null = null;
/** the open database once there is one: writes on pagehide go out in the same task */
let dbNow: IDBDatabase | null = null;

/** The database, or null where IndexedDB will not open (private mode in some browsers): then nothing is kept. */
export function openDb(): Promise<IDBDatabase | null> {
  return (dbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CHATS)) db.createObjectStore(CHATS);
        if (!db.objectStoreNames.contains(SNAPSHOTS)) db.createObjectStore(SNAPSHOTS);
      };
      req.onsuccess = () => resolve((dbNow = req.result));
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  }));
}

const done = (req: IDBRequest) => new Promise<unknown>((resolve, reject) => ((req.onsuccess = () => resolve(req.result)), (req.onerror = () => reject(req.error))));

/** A plain copy with big inline images left out (IndexedDB stores a structured clone). */
const stripped = <T>(value: T, max: number): T => JSON.parse(JSON.stringify(value, (key, v) => (key === "base64" && typeof v === "string" && v.length > max ? undefined : v)));

export type BrowserChatStore = ChatStore & {
  /** write what is waiting now (pagehide) */
  flush(): void;
  /** every copy (for a "clear chat cache" button) */
  clear(): void;
};

/** Reads every chat copy into memory (one await), then serves the core's sync ChatStore from it. */
export async function loadChatCopies(): Promise<BrowserChatStore> {
  const mem = new Map<string, ChatCopy>();
  const db = await openDb();
  if (db) {
    try {
      const tx = db.transaction(CHATS, "readonly");
      const store = tx.objectStore(CHATS);
      const [keys, values] = (await Promise.all([done(store.getAllKeys()), done(store.getAll())])) as [IDBValidKey[], ChatCopy[]];
      const old: string[] = [];
      const now = Date.now();
      keys.forEach((k, i) => {
        const copy = values[i];
        if (typeof k !== "string") return;
        if (!copy || typeof copy.savedAt !== "number" || now - copy.savedAt > CHAT_MAX_AGE_MS) old.push(k);
        else mem.set(k, copy);
      });
      if (old.length) {
        const del = db.transaction(CHATS, "readwrite").objectStore(CHATS);
        for (const k of old) del.delete(k);
      }
    } catch {}
  }

  /** address -> the copy to write, or null = delete */
  const dirty = new Map<string, ChatCopy | null>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const write = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!db || !dirty.size) return dirty.clear();
    try {
      const store = db.transaction(CHATS, "readwrite").objectStore(CHATS);
      for (const [address, copy] of dirty) {
        if (copy) store.put(stripped(copy, CHAT_MAX_INLINE), address);
        else store.delete(address);
      }
    } catch {}
    dirty.clear();
  };
  const soon = () => {
    timer ??= setTimeout(write, WRITE_AFTER_MS);
  };

  return {
    load(address) {
      const copy = mem.get(address);
      return copy && Date.now() - copy.savedAt <= CHAT_MAX_AGE_MS ? copy : null;
    },
    save(address, copy) {
      mem.set(address, copy);
      dirty.set(address, copy);
      soon();
    },
    remove(address) {
      mem.delete(address);
      dirty.set(address, null);
      soon();
    },
    flush: write,
    clear() {
      mem.clear();
      dirty.clear();
      try {
        db?.transaction(CHATS, "readwrite").objectStore(CHATS).clear();
      } catch {}
    },
  };
}

const validSnapshot = (s: unknown): s is SessionSnapshot => {
  const x = s as Partial<SessionSnapshot> | null;
  return !!x && typeof x.savedAt === "number" && !!x.world && Array.isArray(x.world.machines) && Array.isArray(x.world.spaces) && Array.isArray(x.world.agents) && Array.isArray(x.world.panes) && !!x.chats && typeof x.chats === "object";
};

/** The snapshot saved for this profile, or null (none, too old, unreadable). */
export async function readSnapshot(profileId: string): Promise<SessionSnapshot | null> {
  const db = await openDb();
  if (!db) return null;
  try {
    const snap = await done(db.transaction(SNAPSHOTS, "readonly").objectStore(SNAPSHOTS).get(profileId));
    return validSnapshot(snap) && Date.now() - snap.savedAt <= SNAPSHOT_MAX_AGE_MS ? snap : null;
  } catch {
    return null;
  }
}

export function writeSnapshot(profileId: string, snap: SessionSnapshot): void {
  const put = (db: IDBDatabase | null) => {
    try {
      db?.transaction(SNAPSHOTS, "readwrite").objectStore(SNAPSHOTS).put(stripped(snap, SNAPSHOT_MAX_INLINE), profileId);
    } catch {}
  };
  if (dbNow) put(dbNow);
  else void openDb().then(put);
}

export function deleteSnapshot(profileId: string): void {
  void openDb().then((db) => {
    try {
      db?.transaction(SNAPSHOTS, "readwrite").objectStore(SNAPSHOTS).delete(profileId);
    } catch {}
  });
}
