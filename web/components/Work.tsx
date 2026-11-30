import { FolderOpen, GitBranch, History, Menu, Mic, MicOff, Monitor, Paperclip, Plus, Server, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { paneById } from "../state.ts";
import type { LayoutNode, Pane, Space, Tab, World } from "../types.ts";
import { herdrDo, toast } from "../actions.ts";
import { useVoice, voiceAvailable } from "../voice.ts";
import { Editable, ProgramIcon, Spinner, StatusMark } from "./bits.tsx";
import { liveTerminals, loadMoreHistory, Terminal } from "./Terminal.tsx";
import { fromDrop, fromPaste, type Item, quote, send } from "../upload.ts";
import { PATH_DRAG } from "./Files.tsx";
import { NAME } from "../name.ts";

const TAB_DRAG = "application/x-herdr-tab";

/** Closing a tab ends its terminals (and its agents): asked first, as the Herdr app does. */
async function closeTab(space: Space, t: Tab) {
  const last = space.tabs.length === 1;
  const msg = `Close tab "${t.name}"? Its terminals end${t.program?.agent ? `, and ${t.program.name} stops` : ""}.${last ? `\nIt is the last tab: the space "${space.name}" closes too.` : ""}`;
  if (!confirm(msg)) return;
  await herdrDo("tab.close", { id: t.id, confirmed: true });
}

export function TabBar({ space, active, onSelect, onMenu, files, onFiles }: { space?: Space; active?: Tab; onSelect: (id: string) => void; onMenu: () => void; files: boolean; onFiles: () => void }) {
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const tabs = space?.tabs ?? [];
  return (
    <div className="tabs">
      <button className="icon-btn menu-btn" title="Spaces and agents" onClick={onMenu}><Menu size={17} /></button>
      <div className="tabs-scroll">
        {tabs.map((t, i) => {
          const on = t.id === active?.id;
          const from = tabs.findIndex((x) => x.id === drag);
          return (
            <div
              key={t.id}
              className={`tab${on ? " on" : ""}${drag === t.id ? " dragging" : ""}`}
              onClick={() => onSelect(t.id)}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData(TAB_DRAG, t.id);
                e.dataTransfer.effectAllowed = "move";
                setDrag(t.id);
              }}
              onDragEnd={() => (setDrag(null), setOver(null))}
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                setOver(t.id);
              }}
              onDrop={(e) => {
                e.preventDefault();
                if (drag && drag !== t.id) herdrDo("tab.move", { id: drag, to: t.id });
                setDrag(null);
                setOver(null);
              }}
            >
              {drag && over === t.id && drag !== t.id && <div className={`drop-bar ${from < i ? "right" : "left"}`} />}
              <ProgramIcon program={t.program} size={14} />
              <Editable className="tab-name truncate" value={t.name} onSave={(name) => herdrDo("tab.rename", { id: t.id, name })} />
              {t.status === "working" && <Spinner className="st st-spin" />}
              {(t.status === "blocked" || t.status === "done") && <span className="dot6" style={{ background: `var(--${t.status})` }} />}
              {on && space && (
                <span className="tab-close" title="Close tab" onClick={(e) => (e.stopPropagation(), closeTab(space, t))}><X size={12} /></span>
              )}
            </div>
          );
        })}
      </div>
      {space && <NewTab space={space} onMade={onSelect} />}
      {/* only with a tab open: with nothing selected it would list herdr-web's own machine (the container) */}
      {space && active && <button className={`panel-btn${files ? " on" : ""}`} title="Files in the pane's folder" onClick={onFiles}><FolderOpen size={14} />Files</button>}
    </div>
  );
}

/** New tab: a terminal (the space machine's shell), shown here; the Herdr app's view stays. */
function NewTab({ space, onMade }: { space: Space; onMade: (tab: string) => void }) {
  const make = async () => {
    const made = await herdrDo("tab.new", { space: space.id, focus: false });
    if (made?.tab) onMade(made.tab);
  };
  return <button className="icon-btn" title="New terminal" onClick={make}><Plus size={16} /></button>;
}

/** A tab's splits: rows lay children side by side, columns stack them, sized by weight. */
export function PaneTree({ node, world, focused, onFocus, swap }: { node: LayoutNode; world: World; focused?: string; onFocus: (id: string) => void; swap?: boolean }) {
  // drag-to-swap only when the tab has another pane to swap with
  swap ??= countPanes(node) > 1;
  if (node.terminal) {
    const pane = paneById(world, node.terminal);
    return (
      <div className="split-cell" style={{ flexGrow: node.weight }}>
        {pane ? <PaneView pane={pane} paneId={node.id} focused={pane.id === focused} onFocus={() => onFocus(pane.id)} swap={swap} /> : <div className="pane missing">Terminal {node.terminal} is gone.</div>}
      </div>
    );
  }
  return (
    <div className={`split ${node.type === "column" ? "col" : "row"}`} style={{ flexGrow: node.weight }}>
      {node.children?.map((c) => <PaneTree key={c.id} node={c} world={world} focused={focused} onFocus={onFocus} swap={swap} />)}
    </div>
  );
}

const countPanes = (n: LayoutNode): number => (n.terminal ? 1 : (n.children ?? []).reduce((a, c) => a + countPanes(c), 0));

const PANE_DRAG = "application/x-herdr-pane";

function PaneView({ pane, paneId, focused, onFocus, swap }: { pane: Pane; paneId: string; focused: boolean; onFocus: () => void; swap: boolean }) {
  const [drag, setDrag] = useState(0);
  const [swapOver, setSwapOver] = useState(false);
  const [pathOver, setPathOver] = useState(false);
  const [job, setJob] = useState<{ label: string; pct: number; error?: string } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  // spoken words go into this pane's terminal as typed text (no Enter)
  const voice = useVoice((text) => liveTerminals.get(pane.id)?.paste(text));
  const machine = pane.id.includes("/") ? pane.id.split("/")[0] : "this computer";

  // upload, then paste the paths (no Enter) so the agent sees them; the person finishes the message
  const deliver = async (items: Item[]) => {
    if (!items.length) return;
    onFocus();
    setJob({ label: "", pct: 0 });
    try {
      const paths = await send(pane.id, items, (p) => setJob(p));
      const t = liveTerminals.get(pane.id);
      t?.paste(paths.map(quote).join(" ") + " ");
      t?.focus();
      setJob(null);
    } catch (e: any) {
      setJob({ label: "", pct: 0, error: e.message });
      setTimeout(() => setJob(null), 6000);
    }
  };

  const hasFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");
  const isPane = (e: React.DragEvent) => e.dataTransfer.types.includes(PANE_DRAG);
  const isPath = (e: React.DragEvent) => e.dataTransfer.types.includes(PATH_DRAG);
  // a Files row dropped here: type its path (no Enter), only when the file is on this pane's machine
  const typePath = (data: string) => {
    const { machine: from, path } = JSON.parse(data) as { machine: string; path: string };
    const here = pane.id.includes("/") ? pane.id.split("/")[0]! : "";
    if (from !== here) {
      setJob({ label: "", pct: 0, error: `${path} is on ${from || "this computer"}, this terminal is on ${machine}` });
      setTimeout(() => setJob(null), 6000);
      return;
    }
    onFocus();
    const t = liveTerminals.get(pane.id);
    t?.paste(quote(path) + " ");
    t?.focus();
  };
  return (
    <div
      className={`pane${focused ? " focus" : ""}${swapOver ? " swap-target" : ""}`}
      onMouseDown={onFocus}
      onDragEnter={(e) => hasFiles(e) && setDrag((n) => n + 1)}
      onDragLeave={(e) => {
        if (hasFiles(e)) setDrag((n) => Math.max(0, n - 1));
        if (isPane(e) && !e.currentTarget.contains(e.relatedTarget as Node)) setSwapOver(false);
        if (isPath(e) && !e.currentTarget.contains(e.relatedTarget as Node)) setPathOver(false);
      }}
      onDragOver={(e) => {
        if (isPane(e)) {
          e.preventDefault();
          setSwapOver(true);
          return;
        }
        if (isPath(e)) {
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setPathOver(true);
          return;
        }
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDrop={async (e) => {
        if (isPane(e)) {
          e.preventDefault();
          setSwapOver(false);
          const other = e.dataTransfer.getData(PANE_DRAG);
          if (other && other !== paneId) herdrDo("pane.swap", { pane: other, target: paneId });
          return;
        }
        if (isPath(e)) {
          e.preventDefault();
          setPathOver(false);
          typePath(e.dataTransfer.getData(PATH_DRAG));
          return;
        }
        if (!hasFiles(e)) return;
        e.preventDefault();
        setDrag(0);
        deliver(await fromDrop(e.dataTransfer));
      }}
      // a pasted screenshot or file goes to the agent's machine; pasted text stays the terminal's
      onPasteCapture={(e) => {
        if (!e.clipboardData.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        deliver(fromPaste(e.clipboardData.files));
      }}
    >
      <div
        className={`pane-head${swap ? " swap" : ""}`}
        draggable={swap}
        title={swap ? "Drag onto another pane to swap them" : undefined}
        onDragStart={(e) => {
          if (!swap) return e.preventDefault();
          e.dataTransfer.setData(PANE_DRAG, paneId);
          e.dataTransfer.effectAllowed = "move";
        }}
      >
        <ProgramIcon program={pane.program} size={14} />
        <span className="pane-title truncate">{pane.title}</span>
        <span className="pane-cwd truncate">{pane.cwd}</span>
        {pane.status !== "idle" && <StatusMark status={pane.status} />}
        <button className="pane-btn" title="Load more history" onClick={() => toast(loadMoreHistory(pane.id))}><History size={14} /></button>
        {voiceAvailable() && (
          <button className={`pane-btn${voice.on ? " rec" : ""}`} title={voice.on ? "Stop listening" : "Speak: words are typed here (no Enter)"} onClick={() => (onFocus(), voice.toggle())}>
            {voice.on ? <MicOff size={14} /> : <Mic size={14} />}
          </button>
        )}
        <button className="pane-btn" title={`Send files to ${machine}`} onClick={() => picker.current?.click()}><Paperclip size={14} /></button>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            const files = [...(e.target.files ?? [])];
            e.target.value = "";
            deliver(files.map((file) => ({ kind: "file", file })));
          }}
        />
      </div>
      <div className="pane-body">
        <Terminal address={pane.id} focused={focused} />
        {drag > 0 && <div className="drop-zone">Drop to send to {machine}</div>}
        {pathOver && <div className="drop-zone">Drop to type the path</div>}
        {(voice.on || voice.error) && (
          <div className={`upload voice${voice.error ? " failed" : ""}`}>
            {voice.error ?? (
              <>
                <span className="rec-dot" />
                {voice.heard || "Listening…"}
              </>
            )}
          </div>
        )}
        {job && (
          <div className={`upload${job.error ? " failed" : ""}`}>
            {job.error ? `Not sent: ${job.error}` : `Sending ${job.label} · ${Math.round(job.pct * 100)}%`}
            {!job.error && <div className="upload-bar" style={{ width: `${Math.round(job.pct * 100)}%` }} />}
          </div>
        )}
      </div>
    </div>
  );
}

export function StatusBar({ world, space, online }: { world: World; space?: Space; online: boolean }) {
  const needs = world.agents.filter((a) => a.status === "blocked").length;
  return (
    <div className="status">
      {/* only with a space shown: with nothing selected it would name herdr-web's own machine (the container) */}
      {space && (
        <span className="status-item">
          {space.machine ? <Server size={13} /> : <Monitor size={13} />}
          {space.machine ?? (world.machines.find((m) => m.name === null)?.label || "This computer")}
        </span>
      )}
      {space?.git.branch && (
        <span className="status-item"><GitBranch size={13} />{space.git.branch}</span>
      )}
      <span className="status-item">
        <span className="dot6" style={{ background: "var(--dim)" }} />
        {world.agents.length} agents
        {needs > 0 && <span className="needs">· {needs} needs you</span>}
      </span>
      <span className="flex1" />
      {!online ? <span className="needs">{NAME} offline</span> : !world.connected && <span className="needs">herdr-core not connected</span>}
      {space && <Load machine={space.machine ?? null} />}
    </div>
  );
}

type LoadInfo = { cpu?: number; mem?: number; disk?: number } | null;

/** CPU, memory and fullest disk of the shown space's machine, read every 5 s while the page is visible. */
function Load({ machine }: { machine: string | null }) {
  const [load, setLoad] = useState<LoadInfo>(null);
  useEffect(() => {
    let stop = false;
    setLoad(null);
    const read = async () => {
      if (document.hidden) return;
      try {
        const r = await fetch(`/api/load${machine ? `?m=${encodeURIComponent(machine)}` : ""}`);
        if (!stop) setLoad(await r.json());
      } catch {}
    };
    read();
    const t = setInterval(read, 5000);
    document.addEventListener("visibilitychange", read);
    return () => {
      stop = true;
      clearInterval(t);
      document.removeEventListener("visibilitychange", read);
    };
  }, [machine]);
  if (!load) return null;
  const parts = [
    load.cpu !== undefined && `CPU ${load.cpu}%`,
    load.mem !== undefined && `Memory ${load.mem}%`,
    load.disk !== undefined && `Disk ${load.disk}%`,
  ].filter(Boolean);
  return parts.length ? <span className="status-load">{parts.join(" · ")}</span> : null;
}
