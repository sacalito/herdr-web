// The world from the server (WebSocket, reconnects by itself) and this browser's selection.
import { useEffect, useState } from "react";
import type { Pane, Space, Tab, World } from "./types.ts";

const EMPTY: World = { machines: [], spaces: [], agents: [], panes: [], connected: false };

/** The world socket of this tab, and what it last told the server it is looking at (sent again on reconnect). */
let worldSocket: WebSocket | null = null;
let looking: string | null = null;

/** Tells the server which pane this tab shows while visible and focused (it skips pushing that pane's alerts). */
export function setLooking(pane: string | null) {
  if (pane === looking) return;
  looking = pane;
  if (worldSocket?.readyState === WebSocket.OPEN) worldSocket.send(JSON.stringify({ looking }));
}

export function useWorld(): { world: World; online: boolean } {
  const [world, setWorld] = useState<World>(EMPTY);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    let ws: WebSocket | null = null;
    let stop = false;
    let retry: Timer | undefined;
    const open = () => {
      ws = worldSocket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.onopen = () => {
        setOnline(true);
        if (looking) ws?.send(JSON.stringify({ looking }));
      };
      ws.onmessage = (e) => {
        const msg = JSON.parse(e.data);
        if (msg.type === "world") setWorld(msg.world);
      };
      ws.onclose = () => {
        setOnline(false);
        // signed out (cookie expired, or Sign out in another tab): back to the login screen
        fetch("/api/me").then((r) => r.status === 401 && location.reload(), () => {});
        if (!stop) retry = setTimeout(open, 1500);
      };
    };
    open();
    return () => {
      stop = true;
      clearTimeout(retry);
      ws?.close();
    };
  }, []);
  return { world, online };
}

/** What this browser shows: a space, the tab shown in each space, the focused pane. Kept across reloads. */
type Selection = { space: string | null; tabs: Record<string, string>; pane: string | null };
const KEY = "herdr-web.selection";

function load(): Selection {
  try {
    return { space: null, tabs: {}, pane: null, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return { space: null, tabs: {}, pane: null };
  }
}

export function leaves(n: Tab["root"], out: string[] = []): string[] {
  if (n.terminal) out.push(n.terminal);
  for (const c of n.children ?? []) leaves(c, out);
  return out;
}

export function useSelection(world: World) {
  const [sel, setSel] = useState<Selection>(load);
  useEffect(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(sel));
    } catch {}
  }, [sel]);

  const space: Space | undefined = world.spaces.find((s) => s.id === sel.space) ?? world.spaces[0];
  const tab: Tab | undefined = space ? space.tabs.find((t) => t.id === sel.tabs[space.id]) ?? space.tabs[0] : undefined;
  const inTab = tab ? leaves(tab.root) : [];
  const pane: string | undefined = sel.pane && inTab.includes(sel.pane) ? sel.pane : inTab[0];

  return {
    space,
    tab,
    pane,
    selectSpace: (id: string) => setSel((s) => ({ ...s, space: id })),
    selectTab: (spaceId: string, tabId: string) => setSel((s) => ({ ...s, space: spaceId, tabs: { ...s.tabs, [spaceId]: tabId } })),
    focusPane: (spaceId: string, tabId: string, paneId: string) =>
      setSel((s) => ({ space: spaceId, tabs: { ...s.tabs, [spaceId]: tabId }, pane: paneId })),
    /** A machine got a new name: its ids (`<name>/...`) follow, so this browser keeps what it showed. */
    renameMachine: (from: string, to: string) => {
      const fix = (id: string | null) => (id?.startsWith(`${from}/`) ? `${to}/${id.slice(from.length + 1)}` : id);
      setSel((s) => ({
        space: fix(s.space),
        tabs: Object.fromEntries(Object.entries(s.tabs).map(([k, v]) => [fix(k)!, fix(v)!])),
        pane: fix(s.pane),
      }));
    },
  };
}

export const paneById = (world: World, id: string): Pane | undefined => world.panes.find((p) => p.id === id);
