// Copied verbatim from herdr-app src/core/push-answer.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// What a notification's buttons may do (src/ui/push.tsx draws nothing of it; this file has no React Native, so
// tools/core tests run it).
//
// A push from herdr-web names its hub (the hub core's id, hello `core.id`), the agent's terminal, the terminal's
// `turn` and `since` (status time) when it was sent. Approve / Deny / Reply act only:
//   - on the host whose session core id is that hub (never "the active host"),
//   - while that agent is still at that question: same turn, same status time, still blocked;
//   - Approve only on an option that reads like yes; none = the agent opens instead (never option 0).
// A push without hub / turn (an older herdr-web) only opens the agent.
import type { ChatFeed, HerdrSession } from "./contract";
import { isUpdatePush } from "./update-push";

export type PushAction = "open" | "approve" | "deny" | "reply";

export type Answer = {
  action: PushAction;
  address: string;
  /** the profile id a local notification names (test, failed-answer notices) */
  profile?: string;
  /** the hub core id the push came from */
  hub?: string;
  /** the terminal's turn when the push was sent */
  turn?: number;
  /** the terminal's status time (ms epoch) when the push was sent */
  since?: number;
  /** what the push said: Needs you or Done */
  kind?: "blocked" | "done";
  text?: string;
  /** ms epoch the notification was delivered (not tapped) */
  at: number;
};

/** an Approve / Deny / Reply waits this long for the host to be connected and the prompt to be read */
export const ACT_WAIT_MS = 20_000;
/** an answer older than this (from delivery) is dropped instead of sent late */
export const ACT_MAX_AGE_MS = 120_000;
export const MOVED_ON = "It moved on. Open it to answer.";

export const YES = /^\W*(\d+[.)]\s*)?(yes|allow|approve|accept|proceed|continue|ok)\b/i;
export const NO = /^\W*(\d+[.)]\s*)?(no|deny|reject|cancel|stop)\b/i;

/** The button cannot answer it: the agent opens instead, with this sentence. */
export class OpenInstead extends Error {}

/** ms epoch of a notification's date (expo-notifications gives ms; seconds tolerated). Unknown = now. */
export function deliveredAt(date: unknown, now = Date.now()): number {
  const d = typeof date === "number" ? date : typeof date === "string" ? Number(date) : NaN;
  if (!Number.isFinite(d) || d <= 0) return now;
  return d < 1e12 ? d * 1000 : d;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/** A notification's data + the button pressed -> an Answer (null = not about an agent: an "update ready" push
 *  only opens the app). */
export function readAnswer(data: unknown, action: PushAction | null, text: string | undefined | null, date: unknown, now = Date.now()): Answer | null {
  if (isUpdatePush(data)) return null;
  const d = (data ?? {}) as Record<string, unknown>;
  const address = str(d.address);
  if (!address || !action) return null;
  const kind = d.kind === "blocked" || d.kind === "done" ? d.kind : undefined;
  const a: Answer = { action, address, at: deliveredAt(date, now) };
  const profile = str(d.profile);
  const hub = str(d.hub);
  const turn = num(d.turn);
  const since = num(d.since);
  if (profile) a.profile = profile;
  if (hub) a.hub = hub;
  if (turn !== undefined) a.turn = turn;
  if (since !== undefined) a.since = since;
  if (kind) a.kind = kind;
  if (text) a.text = text;
  return a;
}

/** Tied to one hub and one turn: its buttons may act. Otherwise they only open the agent. */
export const canAct = (a: Answer) => !!a.hub && typeof a.turn === "number";

type Host = { session: HerdrSession; profile: { id: string }; active?: boolean; world?: HerdrSession["world"] };

/** The host a push came from: its session core id is the push's hub. Nothing else counts. */
export function hostByHub<H extends Host>(hosts: H[], hub: string | undefined): H | undefined {
  return hub ? hosts.find((h) => h.session.coreId === hub) : undefined;
}

/** For a plain open only: the hub, the profile it names, a host that has this agent, else the active one. */
export function hostToOpen<H extends Host>(hosts: H[], a: Answer): H | undefined {
  const has = (h: H) => {
    const w = h.world ?? h.session.world;
    return w.agents.some((x) => x.address === a.address) || w.panes.some((p) => p.id === a.address);
  };
  return hostByHub(hosts, a.hub) ?? hosts.find((h) => h.profile.id === a.profile) ?? hosts.find(has) ?? hosts.find((h) => h.active) ?? hosts[0];
}

const settling = (s: HerdrSession) => !s.coreId && (s.state.kind === "connecting" || s.state.kind === "reconnecting");

/** Waits (at most `ms`) for the host whose core is `hub`: hosts still connecting may be it. */
export async function findHub<H extends Host>(get: () => H[], hub: string, ms = ACT_WAIT_MS, stepMs = 250): Promise<H | undefined> {
  const end = Date.now() + ms;
  let woken = false;
  for (;;) {
    const hosts = get();
    const h = hostByHub(hosts, hub);
    if (h) return h;
    if (hosts.length && !woken) {
      woken = true;
      for (const x of hosts) if (x.session.state.kind !== "connected") x.session.wake?.();
    }
    if (hosts.length && !hosts.some((x) => settling(x.session))) return undefined;
    if (Date.now() >= end) return undefined;
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

export function until(ok: () => boolean, sub: (fn: () => void) => () => void, ms: number): Promise<boolean> {
  if (ok()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v: boolean) => {
      clearTimeout(timer);
      off();
      resolve(v);
    };
    const off = sub(() => ok() && done(true));
    const timer = setTimeout(() => done(ok()), ms);
  });
}

/** Throws MOVED_ON unless the agent is still at the question the push was about. */
export function stillThere(session: HerdrSession, a: Answer): void {
  const agent = session.world.agents.find((x) => x.address === a.address);
  const turn = session.turnOf?.(a.address);
  if (!agent || turn === undefined || turn !== a.turn) throw new Error(MOVED_ON);
  if (a.since !== undefined && agent.since !== a.since) throw new Error(MOVED_ON);
  // a reply to "Done" goes in as a new message: the finished turn must still be the last one
  const ok = a.action === "reply" && a.kind === "done" ? agent.status === "done" || agent.status === "idle" : agent.status === "blocked";
  if (!ok) throw new Error(MOVED_ON);
}

/** Does what the button said on that agent. Throws a sentence for the user when it cannot (OpenInstead: open it). */
export async function answer(session: HerdrSession, a: Answer, waitMs = ACT_WAIT_MS): Promise<void> {
  if (Date.now() - a.at > ACT_MAX_AGE_MS) throw new Error("That was too long ago. Open the agent to answer.");
  if (!canAct(a)) throw new OpenInstead("Open it to answer.");
  if (a.action === "open") return;
  if (typeof session.wake === "function") session.wake();
  if (!(await until(() => session.state.kind === "connected", (fn) => session.subscribe(fn), waitMs))) throw new Error("Not connected to the host.");
  // the first refresh after a (re)connect: the world and the terminals' turns are current
  await until(() => session.world.connected && session.turnOf?.(a.address) !== undefined, (fn) => session.subscribe(fn), waitMs);
  stillThere(session, a);
  const feed: ChatFeed = session.chat(a.address);
  const sub = (fn: () => void) => feed.subscribe(fn);
  if (a.action === "reply") {
    const text = a.text?.trim();
    if (!text) return;
    if (a.kind === "done") {
      stillThere(session, a);
      await session.send(a.address, text);
      return;
    }
    // a prompt is open: the text goes in as "no, do this instead"
    if (!(await until(() => !!feed.prompt, sub, 10_000)) || !feed.prompt) throw new OpenInstead("Could not read its question. Open it to answer.");
    stillThere(session, a);
    await feed.choose(null, text);
    return;
  }
  if (!(await until(() => !!feed.prompt, sub, 10_000)) || !feed.prompt) throw new Error("It is not waiting for an answer any more.");
  stillThere(session, a);
  const options = feed.prompt.options;
  if (a.action === "approve") {
    const at = options.findIndex((o) => YES.test(o.label));
    if (at < 0) throw new OpenInstead("No yes option on its question. Open it to answer.");
    await feed.choose(at);
    return;
  }
  const tell = feed.prompt.tellInsteadKeys?.join(" ");
  const at = options.findIndex((o) => NO.test(o.label) && o.keys.join(" ") !== tell);
  if (at >= 0) await feed.choose(at);
  else await session.keys(a.address, ["esc"]);
}
