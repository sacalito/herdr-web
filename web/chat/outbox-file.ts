// Ported from herdr-app src/ui/chat/outbox-file.ts at 5772389 (same API).
// The outbox, one entry per host: written before each send and on every change, so a message survives a reload.
// herdr-web: localStorage `herdr-web.chat.outbox.<profile id>` (the app's web preview did the same).
import type { Out } from "./outbox-logic";
import { PREFIX } from "./storage";

/** terminal address -> its outbox, oldest first */
export type SavedOutbox = Record<string, Out[]>;

const VERSION = 1;
const safe = (id: string) => id.replace(/[^\w.-]+/g, "_");
const webKey = (profileId: string) => `${PREFIX}outbox.${safe(profileId)}`;

export function readOutbox(profileId: string): SavedOutbox {
  try {
    const raw = globalThis.localStorage?.getItem(webKey(profileId)) ?? null;
    if (!raw) return {};
    const data = JSON.parse(raw) as { v?: number; chats?: SavedOutbox };
    return data?.v === VERSION && data.chats && typeof data.chats === "object" ? data.chats : {};
  } catch {
    return {};
  }
}

export function writeOutbox(profileId: string, chats: SavedOutbox): void {
  const empty = Object.keys(chats).length === 0;
  try {
    if (empty) globalThis.localStorage?.removeItem(webKey(profileId));
    else globalThis.localStorage?.setItem(webKey(profileId), JSON.stringify({ v: VERSION, chats }));
  } catch {}
}

/** A host deleted: its outbox goes with it. */
export const deleteOutbox = (profileId: string) => writeOutbox(profileId, {});
