// Copied verbatim from herdr-app src/core/push-clear.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Which agent notifications on the phone are over (src/ui/push-clear.ts takes them away). No React Native here,
// so tools/core tests run it.
//
// Two ways one ends:
//   - herdr-web sends a silent push {kind: "clear", address, hub} when the agent leaves Needs you / Done (answered
//     on the computer or in herdr-web, /clear, a Done looked at in the Herdr app) or a herdr-web tab opens it. The
//     background task takes away every notification of that agent on that hub. iOS lets only a few of these wake
//     the app per hour, and none after a swipe-away: the sweep below catches the rest.
//   - the sweep, while the app is open: a notification whose agent is gone, moved on (status is no longer the
//     one it was sent for) or is the pane on screen.
import type { HerdrSession } from "./contract";

/** What a notification of ours carries (APNs `body` / FCM `body` JSON = expo's `data`). */
export type PushData = { kind?: string; address?: string; hub?: string };

export function readData(data: unknown): PushData {
  if (!data || typeof data !== "object") return {};
  const d = data as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  return { kind: str(d.kind), address: str(d.address), hub: str(d.hub) };
}

/** The background task's payload: `data.dataString` = the push's body as JSON (iOS and Android alike). */
export function readClear(payload: unknown): { address: string; hub?: string } | null {
  const p = payload as { data?: { dataString?: unknown } } | null;
  const s = p?.data?.dataString;
  if (typeof s !== "string") return null;
  try {
    const d = readData(JSON.parse(s));
    return d.kind === "clear" && d.address ? { address: d.address, ...(d.hub ? { hub: d.hub } : {}) } : null;
  } catch {
    return null;
  }
}

/** Same agent: same address, and the same hub when both name one (two hosts can both have `t4`). */
export const sameAgent = (d: PushData, address: string, hub?: string) => d.address === address && (!hub || !d.hub || d.hub === hub);

type Host = { session: Pick<HerdrSession, "coreId" | "state" | "world">; active?: boolean };
export type Shown = { id: string; data: PushData };

/** The sweep: ids of the shown agent notifications that are over. Only a live, connected host decides; a
 *  notification it cannot tie to one host is left alone. */
export function overNow(shown: Shown[], hosts: Host[], looking: string | null): string[] {
  const live = hosts.filter((h) => h.session.state.kind === "connected" && h.session.world.connected);
  const out: string[] = [];
  for (const n of shown) {
    const { kind, address, hub } = n.data;
    if ((kind !== "blocked" && kind !== "done") || !address) continue;
    let host: Host | undefined;
    if (hub) host = live.find((h) => h.session.coreId === hub);
    else {
      // an older herdr-web (no hub): only when exactly one host has that address
      const has = live.filter((h) => h.session.world.agents.some((a) => a.address === address));
      host = has.length === 1 ? has[0] : undefined;
    }
    if (!host) continue;
    const agent = host.session.world.agents.find((a) => a.address === address);
    if (!agent || agent.status !== kind || (host.active && looking === address)) out.push(n.id);
  }
  return out;
}
