// Web Push: "Needs you" / "Done" notifications that reach a browser with no herdr-web tab open.
// The server watches the agents (alerts.ts in the page only works while a tab is open) and pushes to every
// browser that turned Desktop notifications on. Its service worker (web/sw.js) shows them.
// Keys (VAPID, made once) and the browsers' subscriptions: ~/.config/herdr-web/push.json (/data in Docker).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { generateVAPIDKeys, type PushSubscription, sendNotification, setVapidDetails } from "web-push";
import type { Agent, Status, World } from "../web/types.ts";

const FILE = join(homedir(), ".config", "herdr-web", "push.json");
/** A push older than this is dropped by the push service (the browser was off): stale news. */
const TTL = 3600;

type Sub = PushSubscription & { label?: string; added: number };
type Store = { publicKey: string; privateKey: string; subs: Sub[] };

function load(): Store {
  try {
    return JSON.parse(readFileSync(FILE, "utf8"));
  } catch {
    const keys = generateVAPIDKeys();
    const s: Store = { ...keys, subs: [] };
    save(s);
    return s;
  }
}

function save(s: Store) {
  if (!existsSync(dirname(FILE))) mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(s, null, 2));
}

const store = load();
// contact sent to push services (a mailto: or https URL): .env HERDR_WEB_PUSH_SUBJECT
setVapidDetails(process.env.HERDR_WEB_PUSH_SUBJECT || "https://github.com/sacalito/herdr-web", store.publicKey, store.privateKey);

export const publicKey = () => store.publicKey;

export function subscribe(sub: PushSubscription, label?: string) {
  if (!sub?.endpoint?.startsWith("https://") || !sub.keys?.p256dh || !sub.keys?.auth) throw new Error("bad subscription");
  store.subs = store.subs.filter((s) => s.endpoint !== sub.endpoint);
  store.subs.push({ endpoint: sub.endpoint, keys: sub.keys, label: label?.slice(0, 200), added: Date.now() });
  save(store);
}

export function unsubscribe(endpoint: string) {
  store.subs = store.subs.filter((s) => s.endpoint !== endpoint);
  save(store);
}

export type Payload = { title: string; body: string; tag: string; address?: string; space?: string; tab?: string };

/** Sends to every subscribed browser (or just `only`); drops the ones the push service says are gone. */
export async function push(p: Payload, only?: string) {
  const subs = store.subs.filter((s) => !only || s.endpoint === only);
  const gone: string[] = [];
  await Promise.all(
    subs.map((s) =>
      sendNotification(s, JSON.stringify(p), { TTL, urgency: "high" }).catch((e) => {
        if (e?.statusCode === 404 || e?.statusCode === 410) gone.push(s.endpoint);
        else console.error(`push to ${new URL(s.endpoint).host}: ${e?.statusCode ?? ""} ${e?.body ?? e?.message ?? e}`);
      }),
    ),
  );
  if (gone.length) {
    store.subs = store.subs.filter((s) => !gone.includes(s.endpoint));
    save(store);
  }
  return subs.length - gone.length;
}

/** Watches the world: an agent that changes to Needs you or Done is pushed, unless an open herdr-web tab is
 *  looking at its pane right now (`looking`). The first world is the starting point, not news.
 *  `native` (server/apns.ts, phones): gets every one of them, looked at or not (a phone has no looking signal). */
export function watchAgents(looking: (address: string) => boolean, native?: (p: Payload, a: Agent) => void) {
  let last: Map<string, Status> | null = null;
  const sent = new Set<string>();
  return (world: World) => {
    if (!world.connected) return;
    const before = last;
    last = new Map(world.agents.map((a) => [a.address, a.status]));
    if (!before || (!store.subs.length && !native)) return;
    for (const a of world.agents) {
      const was = before.get(a.address);
      if (!was || was === a.status || (a.status !== "blocked" && a.status !== "done")) continue;
      const key = `${a.address}:${a.status}:${a.since}`;
      if (sent.has(key)) continue;
      sent.add(key);
      if (sent.size > 500) sent.delete(sent.values().next().value!);
      const p = payload(a);
      native?.(p, a);
      if (store.subs.length && !looking(a.address)) push(p);
    }
  };
}

/** Same words as the in-page notification (web/alerts.ts). */
function payload(a: Agent): Payload {
  return {
    title: `${a.spaceName} · ${a.detail}`,
    body: `${a.status === "blocked" ? "Needs you" : "Done"}${a.machine ? ` · ${a.machine}` : ""} · ${a.program.name}`,
    tag: `herdr-web:${a.address}`,
    address: a.address,
    space: a.space,
    tab: a.tab,
  };
}
