// Spaces, tabs and splits, written by herdr-web itself (no Herdr app needed).
// Each machine's layout is its core's `herdr-app` document, in the Herdr app's own format, so the
// Herdr app (on any desktop connected to the same machines) shows every change live.
// Writes are compare-and-set (`doc.set` with the version read): when someone else wrote in
// between, the change is applied again on the fresh document. Fields we don't know are kept.
// Terminals get the app's labels (`herdr.space`, `herdr.tab`) and `keep`, as the app starts them.
import { randomBytes } from "node:crypto";
import type { HcConnection } from "./hc/connection.ts";

type Node = { id: string; type: string; children?: Node[]; content?: { terminal?: string }; size?: { weight?: number }; [k: string]: unknown };
type DocTab = { id: string; name: string; root: Node; [k: string]: unknown };
type DocSpace = { id: string; name: string; folder?: string; tabs: DocTab[]; [k: string]: unknown };
type Doc = { spaces: DocSpace[]; [k: string]: unknown };

const DOC = "herdr-app";
const newId = (prefix: string) => prefix + randomBytes(16).toString("hex");

/** `server-1/sp…` -> ["server-1", "sp…"]; `sp…` -> [null, "sp…"] */
export function split(id: string): [string | null, string] {
  const i = id.indexOf("/");
  return i < 0 ? [null, id] : [id.slice(0, i), id.slice(i + 1)];
}
const join = (m: string | null, id: string) => (m ? `${m}/${id}` : id);
const on = (m: string | null) => (m ? { on: m } : {});

/** Read-modify-write of a machine's layout, retried when the document changed in between. */
async function update(hc: HcConnection, m: string | null, change: (doc: Doc) => void) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const got = await hc.call<{ value: Doc | null; version: number }>("doc.get", { name: DOC, ...on(m) });
    const doc: Doc = got.value && Array.isArray(got.value.spaces) ? got.value : { ...(got.value ?? {}), spaces: [] };
    change(doc);
    try {
      await hc.call("doc.set", { name: DOC, value: doc, version: got.version, ...on(m) });
      return;
    } catch (e: any) {
      // retry only when the document really changed meanwhile; any other refusal is the answer
      const now = await hc.call<{ version: number }>("doc.get", { name: DOC, ...on(m) }).catch(() => null);
      if (!now || now.version === got.version) throw e;
    }
  }
  throw new Error("the layout kept changing; try again");
}

const block = (terminal: string): Node => ({ id: newId("p"), type: "block", content: { terminal } });

function leaves(n: Node, out: Node[] = []): Node[] {
  if (n.content?.terminal) out.push(n);
  for (const c of n.children ?? []) leaves(c, out);
  return out;
}

/** A new shell on machine `m` in folder `cwd`, labeled for a space and tab. Returns its local address (`t7`). */
async function startShell(hc: HcConnection, m: string | null, space: string, tab: string, cwd?: string): Promise<string> {
  const r = await hc.call<{ address: string }>("terminal.run", {
    labels: { "herdr.space": space, "herdr.tab": tab },
    keep: true,
    no_parent: true,
    ...(cwd ? { cwd } : {}),
    ...on(m),
  });
  return split(r.address)[1];
}

/** New space with one shell, on a machine (null = this one). */
export async function spaceNew(hc: HcConnection, m: string | null, name = "") {
  const sp = newId("sp");
  const tb = newId("tb");
  const t = await startShell(hc, m, sp, tb);
  await update(hc, m, (doc) => {
    if (doc.spaces.some((s) => s.id === sp)) return;
    doc.spaces.push({ id: sp, name, folder: "", tabs: [{ id: tb, name: "", root: { id: tb, type: "row", children: [block(t)] } }] });
  });
  return { space: join(m, sp), tab: join(m, tb), terminal: join(m, t) };
}

/** New tab with one shell in a space, starting in `cwd` (the space's folder). */
export async function tabNew(hc: HcConnection, spaceId: string, cwd?: string) {
  const [m, sp] = split(spaceId);
  const tb = newId("tb");
  const t = await startShell(hc, m, sp, tb, cwd);
  await update(hc, m, (doc) => {
    const s = doc.spaces.find((x) => x.id === sp);
    if (!s) throw new Error("that space is gone");
    if (!s.tabs.some((x) => x.id === tb)) s.tabs.push({ id: tb, name: "", root: { id: tb, type: "row", children: [block(t)] } });
  });
  return { space: spaceId, tab: join(m, tb), terminal: join(m, t) };
}

/** Close a tab: its terminals end; the last tab closes its space. */
export async function tabClose(hc: HcConnection, tabId: string) {
  const [m, tb] = split(tabId);
  let ended: string[] = [];
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) {
      const tab = s.tabs.find((x) => x.id === tb);
      if (!tab) continue;
      ended = leaves(tab.root).map((n) => n.content!.terminal!);
      s.tabs = s.tabs.filter((x) => x.id !== tb);
    }
    doc.spaces = doc.spaces.filter((s) => s.tabs.length > 0);
  });
  for (const t of ended) {
    const addr = join(m, t);
    await hc.call("terminal.kill", { terminal: addr }).catch(() => {});
    await hc.call("terminal.rm", { terminal: addr }).catch(() => {});
  }
  return { ok: true };
}

export async function spaceRename(hc: HcConnection, spaceId: string, name: string) {
  const [m, sp] = split(spaceId);
  await update(hc, m, (doc) => {
    const s = doc.spaces.find((x) => x.id === sp);
    if (s) s.name = name;
  });
  return { ok: true };
}

export async function tabRename(hc: HcConnection, tabId: string, name: string) {
  const [m, tb] = split(tabId);
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) for (const t of s.tabs) if (t.id === tb) t.name = name;
  });
  return { ok: true };
}

/** Move an item to where `to` is (within the same list). */
function moveTo<T extends { id: string }>(list: T[], id: string, to: string) {
  const from = list.findIndex((x) => x.id === id);
  const at = list.findIndex((x) => x.id === to);
  if (from < 0 || at < 0 || from === at) return;
  const [item] = list.splice(from, 1);
  list.splice(at, 0, item!);
}

export async function spaceMove(hc: HcConnection, spaceId: string, toId: string) {
  const [m, sp] = split(spaceId);
  const [m2, to] = split(toId);
  if (m !== m2) throw new Error("a space moves only within its machine");
  await update(hc, m, (doc) => moveTo(doc.spaces, sp, to));
  return { ok: true };
}

export async function tabMove(hc: HcConnection, tabId: string, toId: string) {
  const [m, tb] = split(tabId);
  const [, to] = split(toId);
  await update(hc, m, (doc) => {
    for (const s of doc.spaces) if (s.tabs.some((t) => t.id === tb)) moveTo(s.tabs, tb, to);
  });
  return { ok: true };
}

/** Swap two panes of a tab (their places; sizes stay where they are). */
export async function paneSwap(hc: HcConnection, paneId: string, targetId: string) {
  const [m, a] = split(paneId);
  const [, b] = split(targetId);
  await update(hc, m, (doc) => {
    for (const s of doc.spaces)
      for (const t of s.tabs) {
        const all = leaves(t.root);
        const x = all.find((n) => n.id === a);
        const y = all.find((n) => n.id === b);
        if (!x || !y) continue;
        [x.id, y.id] = [y.id, x.id];
        [x.content, y.content] = [y.content, x.content];
      }
  });
  return { ok: true };
}
