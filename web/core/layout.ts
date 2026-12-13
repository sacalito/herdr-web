// Copied verbatim from herdr-app src/core/layout.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Spaces, tabs and splits, written by the app itself (no Herdr app needed). Port of herdr-web
// server/layout.ts. Each machine's layout is its core's `herdr-app` document, in the Herdr app's own
// format, so a running Herdr app (or herdr-web) shows every change live.
// Writes are compare-and-set (`doc.set` with the version read): when someone else wrote in between,
// the change is applied again on the fresh document. Fields we don't know are kept.
// Terminals get the app's labels (`herdr.space`, `herdr.tab`) and `keep`, as the app starts them.
import type { LayoutCommand, World } from "./contract";
import { randomHex } from "./bytes";

/** What layout needs from a connection (HcClient fits; tests pass a fake). */
export type Caller = { call<T = any>(method: string, params?: Record<string, unknown>): Promise<T> };

export type Node = { id: string; type: string; children?: Node[]; content?: { terminal?: string }; size?: { weight?: number }; [k: string]: unknown };
export type DocTab = { id: string; name: string; root: Node; [k: string]: unknown };
export type DocSpace = { id: string; name: string; folder?: string; tabs: DocTab[]; [k: string]: unknown };
export type Doc = { spaces: DocSpace[]; [k: string]: unknown };

const DOC = "herdr-app";
const newId = (prefix: string) => prefix + randomHex(16);

/** `server-1/sp…` -> ["server-1", "sp…"]; `sp…` -> [null, "sp…"] */
export function split(id: string): [string | null, string] {
  const i = id.indexOf("/");
  return i < 0 ? [null, id] : [id.slice(0, i), id.slice(i + 1)];
}
const join = (m: string | null, id: string) => (m ? `${m}/${id}` : id);
const on = (m: string | null) => (m ? { on: m } : {});

/** Read-modify-write of a machine's layout, retried when the document changed in between. */
export async function update(hc: Caller, m: string | null, change: (doc: Doc) => void) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const got = await hc.call<{ value: Doc | null; version: number }>("doc.get", { name: DOC, ...on(m) });
    const doc: Doc = got.value && Array.isArray(got.value.spaces) ? got.value : { ...(got.value ?? {}), spaces: [] };
    change(doc);
    try {
      await hc.call("doc.set", { name: DOC, value: doc, version: got.version, ...on(m) });
      return;
    } catch (e) {
      // retry only when the document really changed meanwhile; any other refusal is the answer
      const now = await hc.call<{ version: number }>("doc.get", { name: DOC, ...on(m) }).catch(() => null);
      if (!now || now.version === got.version) throw e;
    }
  }
  throw new Error("the layout kept changing; try again");
}

const block = (terminal: string): Node => ({ id: newId("p"), type: "block", content: { terminal } });

function leafNodes(n: Node, out: Node[] = []): Node[] {
  if (n.content?.terminal) out.push(n);
  for (const c of n.children ?? []) leafNodes(c, out);
  return out;
}

/**
 * A new terminal on machine `m` in folder `cwd`, labeled for a space and tab: the machine's shell, or
 * `argv` (an agent). Returns its local address (`t7`).
 */
async function startShell(hc: Caller, m: string | null, space: string, tab: string, cwd?: string, argv?: string[]): Promise<string> {
  const r = await hc.call<{ address: string }>("terminal.run", {
    labels: { "herdr.space": space, "herdr.tab": tab },
    keep: true,
    no_parent: true,
    ...(argv?.length ? { argv } : {}),
    ...(cwd ? { cwd } : {}),
    ...on(m),
  });
  return split(r.address)[1];
}

/** New space with one shell, on a machine (null = the hub). */
export async function spaceNew(hc: Caller, m: string | null, name = "", cwd?: string, argv?: string[]) {
  const sp = newId("sp");
  const tb = newId("tb");
  const t = await startShell(hc, m, sp, tb, cwd, argv);
  await update(hc, m, (doc) => {
    if (doc.spaces.some((s) => s.id === sp)) return;
    doc.spaces.push({ id: sp, name, folder: cwd ?? "", tabs: [{ id: tb, name: "", root: { id: tb, type: "row", children: [block(t)] } }] });
  });
  return { space: join(m, sp), tab: join(m, tb), terminal: join(m, t) };
}

/** New tab with one shell in a space, starting in `cwd` (the space's folder). */
export async function tabNew(hc: Caller, spaceId: string, cwd?: string, argv?: string[]) {
  const [m, sp] = split(spaceId);
  const tb = newId("tb");
  const t = await startShell(hc, m, sp, tb, cwd, argv);
  await update(hc, m, (doc) => {
    const s = doc.spaces.find((x) => x.id === sp);
    if (!s) throw new Error("that space is gone");
    if (!s.tabs.some((x) => x.id === tb)) s.tabs.push({ id: tb, name: "", root: { id: tb, type: "row", children: [block(t)] } });
  });
  return { space: spaceId, tab: join(m, tb), terminal: join(m, t) };
}

/** Close a tab: its terminals end; the last tab closes its space. */
export async function tabClose(hc: Caller, tabId: string) {
  const [m, tb] = split(tabId);
  let ended: string[] = [];
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) {
      const tab = s.tabs.find((x) => x.id === tb);
      if (!tab) continue;
      ended = leafNodes(tab.root).map((n) => n.content!.terminal!);
      s.tabs = s.tabs.filter((x) => x.id !== tb);
    }
    doc.spaces = doc.spaces.filter((s) => s.tabs.length > 0);
  });
  for (const t of ended) {
    const addr = join(m, t);
    await hc.call("terminal.kill", { terminal: addr }).catch(() => {});
    await hc.call("terminal.rm", { terminal: addr }).catch(() => {});
  }
}

export async function spaceRename(hc: Caller, spaceId: string, name: string) {
  const [m, sp] = split(spaceId);
  await update(hc, m, (doc) => {
    const s = doc.spaces.find((x) => x.id === sp);
    if (s) s.name = name;
  });
}

export async function tabRename(hc: Caller, tabId: string, name: string) {
  const [m, tb] = split(tabId);
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) for (const t of s.tabs) if (t.id === tb) t.name = name;
  });
}

/** Move an item to position `to` (0-based, clamped) within its list. */
export function moveToIndex<T extends { id: string }>(list: T[], id: string, to: number) {
  const from = list.findIndex((x) => x.id === id);
  if (from < 0) return;
  const at = Math.max(0, Math.min(list.length - 1, Math.floor(to)));
  if (from === at) return;
  const [item] = list.splice(from, 1);
  list.splice(at, 0, item!);
}

/** Moves a space to position `to` among its machine's spaces. */
export async function spaceMove(hc: Caller, spaceId: string, to: number) {
  const [m, sp] = split(spaceId);
  await update(hc, m, (doc) => moveToIndex(doc.spaces, sp, to));
}

/** Moves a tab to position `to` within its space. */
export async function tabMove(hc: Caller, tabId: string, to: number) {
  const [m, tb] = split(tabId);
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) if (s.tabs.some((t) => t.id === tb)) moveToIndex(s.tabs, tb, to);
  });
}

/** Swap two panes of a tab (their places; sizes stay where they are). Pane = layout block id (LayoutNode.id) or its terminal address. */
export async function paneSwap(hc: Caller, paneId: string, targetId: string) {
  const [m, a] = split(paneId);
  const [m2, b] = split(targetId);
  if (m !== m2) throw new Error("panes swap only within one tab");
  await update(hc, m, (doc) => {
    for (const s of doc.spaces)
      for (const t of s.tabs) {
        const all = leafNodes(t.root);
        const x = all.find((n) => n.id === a || n.content?.terminal === a);
        const y = all.find((n) => n.id === b || n.content?.terminal === b);
        if (!x || !y) continue;
        [x.id, y.id] = [y.id, x.id];
        [x.content, y.content] = [y.content, x.content];
      }
  });
}

/**
 * Runs one LayoutCommand (herdr-web /api/do). `world` = the current world, for a new tab's folder
 * (it starts where the space's first terminal is now, as in the Herdr app).
 */
export async function runLayout(hc: Caller, cmd: LayoutCommand, world: World): Promise<void> {
  switch (cmd.command) {
    case "space.new":
      await spaceNew(hc, cmd.args.machine || null);
      return;
    case "tab.new": {
      const space = world.spaces.find((x) => x.id === cmd.args.space);
      const first = space?.tabs.flatMap((t) => world.panes.filter((p) => p.tab === t.id))[0];
      await tabNew(hc, cmd.args.space, first?.path);
      return;
    }
    case "tab.close":
      await tabClose(hc, cmd.args.id);
      return;
    case "space.rename":
      await spaceRename(hc, cmd.args.id, String(cmd.args.name ?? ""));
      return;
    case "tab.rename":
      await tabRename(hc, cmd.args.id, String(cmd.args.name ?? ""));
      return;
    case "space.move":
      await spaceMove(hc, cmd.args.id, cmd.args.to);
      return;
    case "tab.move":
      await tabMove(hc, cmd.args.id, cmd.args.to);
      return;
    case "pane.swap":
      await paneSwap(hc, cmd.args.pane, cmd.args.target);
      return;
    // back to Done: herdr.seen is the Herdr app's "looked at this turn" mark (shared with the app)
    case "agent.unread":
      await hc.call("terminal.label", { terminal: String(cmd.args.terminal ?? ""), labels: { "herdr.seen": "" } });
      return;
    default:
      throw new Error(`unknown command ${(cmd as { command: string }).command}`);
  }
}
