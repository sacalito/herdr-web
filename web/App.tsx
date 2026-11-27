import { useEffect, useRef, useState } from "react";
import { FilesPanel } from "./components/Files.tsx";
import { KeyBar } from "./components/KeyBar.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { PaneTree, StatusBar, TabBar } from "./components/Work.tsx";
import { useToast } from "./actions.ts";
import { useAlerts } from "./alerts.ts";
import { paneById, useSelection, useWorld } from "./state.ts";
import type { Space, Tab, World } from "./types.ts";
import { NAME } from "./name.ts";

export function App() {
  const { world, online } = useWorld();
  const base = useSelection(world);
  // phones: the sidebar is a drawer; picking a space or an agent closes it
  const [drawer, setDrawer] = useState(false);
  const [width, startResize, sizingSidebar] = useDragWidth("herdr-web.sidebar-width", 200, 480, 268, 1);
  const [filesWidth, startFilesResize, sizingFiles] = useDragWidth("herdr-web.files-width", 260, 900, 380, -1);
  // the Files panel, open or not, per browser
  const [files, setFiles] = useState(() => {
    try {
      return localStorage.getItem("herdr-web.files") === "1";
    } catch {
      return false;
    }
  });
  const toggleFiles = (on: boolean) => {
    setFiles(on);
    try {
      localStorage.setItem("herdr-web.files", on ? "1" : "0");
    } catch {}
  };
  const sel = {
    ...base,
    selectSpace: (id: string) => (base.selectSpace(id), setDrawer(false)),
    focusPane: (s: string, t: string, p: string) => (base.focusPane(s, t, p), setDrawer(false)),
  };
  const { space, tab, pane } = sel;
  const toast = useToast();
  useAlerts(world, pane, (a) => sel.focusPane(a.space, a.tab, a.address));
  useOpenFromNotification(sel.focusPane);
  const kept = useKeptTabs(world, tab?.id, space);

  return (
    <div className={`app${drawer ? " drawer" : ""}`} style={{ ["--sidebar-w" as string]: `${width}px`, ["--files-w" as string]: `${filesWidth}px` }}>
      <Sidebar world={world} sel={sel} />
      <div className={`sidebar-grip${sizingSidebar ? " on" : ""}`} onPointerDown={startResize} title="Drag to resize" />
      {drawer && <div className="scrim" onClick={() => setDrawer(false)} />}
      <main className="work">
        <TabBar space={space} active={tab} onSelect={(t) => space && sel.selectTab(space.id, t)} onMenu={() => setDrawer(true)} files={files} onFiles={() => toggleFiles(!files)} />
        <div className="work-body">
          {kept.map(({ space: s, tab: t }) => (
            <div key={t.id} className="tab-view" hidden={t.id !== tab?.id}>
              <PaneTree node={t.root} world={world} focused={t.id === tab?.id ? pane : undefined} onFocus={(p) => sel.focusPane(s.id, t.id, p)} />
            </div>
          ))}
          {!(tab && space) && (
            <div className="empty">{!online ? `Connecting to ${NAME}…` : !world.connected ? "Connecting to herdr-core…" : "No spaces yet."}</div>
          )}
          {files && tab && space && <div className={`files-grip${sizingFiles ? " on" : ""}`} onPointerDown={startFilesResize} title="Drag to resize" />}
          {files && tab && space && <FilesPanel machine={space?.machine ?? null} start={paneById(world, pane ?? "")?.path} onClose={() => toggleFiles(false)} />}
        </div>
        <KeyBar pane={pane} />
        <StatusBar world={world} space={space} online={online} />
        {toast && <div className="toast">{toast}</div>}
      </main>
    </div>
  );
}

/** A clicked push notification (web/sw.js) shows its agent's pane: a message to an open tab, or ?open= on a new one. */
function useOpenFromNotification(focusPane: (space: string, tab: string, pane: string) => void) {
  const fn = useRef(focusPane);
  fn.current = focusPane;
  useEffect(() => {
    const open = (d: { space?: string; tab?: string; address?: string }) => d.space && d.tab && d.address && fn.current(d.space, d.tab, d.address);
    const q = new URLSearchParams(location.search).get("open");
    if (q) {
      try {
        open(JSON.parse(q));
      } catch {}
      history.replaceState(null, "", location.pathname);
    }
    const onMsg = (e: MessageEvent) => e.data?.type === "open" && open(e.data);
    navigator.serviceWorker?.addEventListener("message", onMsg);
    return () => navigator.serviceWorker?.removeEventListener("message", onMsg);
  }, []);
}

/** Tabs kept open in the background, so switching back is instant (no re-attach, no history replay). */
const KEEP_TABS = 10;

/** Every tab of the shown space is mounted (hidden ones attach and load their history in the background), plus the
 *  other tabs opened in this browser until they close or fall out of the last KEEP_TABS used.
 *  Kept in first-opened order: React never moves a live terminal in the page. */
function useKeptTabs(world: World, active?: string, space?: Space): { space: Space; tab: Tab }[] {
  const used = useRef(new Map<string, number>());
  if (active) used.current.set(active, Date.now());
  const shown = new Set(space?.tabs.map((t) => t.id));
  for (const id of shown) if (!used.current.has(id)) used.current.set(id, 0);
  const all = new Map(world.spaces.flatMap((s) => s.tabs.map((t) => [t.id, { space: s, tab: t }] as const)));
  for (const id of used.current.keys()) if (!all.has(id)) used.current.delete(id);
  while (used.current.size > KEEP_TABS) {
    const oldest = [...used.current].filter(([id]) => !shown.has(id) && id !== active).sort((a, b) => a[1] - b[1])[0];
    if (!oldest) break;
    used.current.delete(oldest[0]);
  }
  return [...used.current.keys()].map((id) => all.get(id)!);
}

/**
 * A width dragged on an edge, kept per browser: the sidebar (right edge, dir 1, 200-480 px) and the
 * Files panel (left edge, dir -1: dragging left widens it, 260-900 px). Returns [width, start, dragging].
 */
function useDragWidth(key: string, min: number, max: number, def: number, dir: 1 | -1): [number, (e: React.PointerEvent) => void, boolean] {
  const [width, setWidth] = useState(() => {
    try {
      return Math.min(max, Math.max(min, Number(localStorage.getItem(key)) || def));
    } catch {
      return def;
    }
  });
  const [dragging, setDragging] = useState(false);
  const start = (e: React.PointerEvent) => {
    e.preventDefault();
    const x0 = e.clientX;
    const w0 = width;
    let w = w0;
    setDragging(true);
    document.body.classList.add("resizing");
    const move = (m: PointerEvent) => {
      w = Math.min(max, Math.max(min, w0 + dir * (m.clientX - x0)));
      setWidth(w);
    };
    const up = () => {
      setDragging(false);
      document.body.classList.remove("resizing");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      try {
        localStorage.setItem(key, String(w));
      } catch {}
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return [width, start, dragging];
}
