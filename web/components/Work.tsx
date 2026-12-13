import { Bot, Ellipsis, FolderOpen, GitBranch, History, Menu, MessagesSquare, Mic, MicOff, Monitor, Paperclip, Plus, Search, Server, SquareTerminal, TextSearch, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { paneById } from "../state.ts";
import type { Agent, LayoutNode, Pane, Space, Tab, World } from "../types.ts";
import { ChatView } from "../chat/ChatView";
import { openResume } from "../chat/commands";
import { insertIntoDraft } from "../chat/drafts";
import { chatKey, WEB_PROFILE_ID } from "../chat/key";
import { Spinner as ChatSpinner, Tap } from "../chat/kit";
import { openNewAgent } from "../chat/NewAgent";
import { sheet } from "../chat/overlay";
import { rememberPaneView, usePrefs } from "../chat/prefs";
import { openSearch } from "../chat/SearchDialog";
import { useCoreSession, useCoreWorld } from "../chat/session";
import { setSearching } from "../chat/store";
import "../chat/pane-chat.css";
import { herdrDo, toast } from "../actions.ts";
import { useVoice, voiceAvailable } from "../voice.ts";
import { Editable, ProgramIcon, Spinner, StatusMark } from "./bits.tsx";
import { liveTerminals, loadMoreHistory, Terminal } from "./Terminal.tsx";
import { fromDrop, fromPaste, type Item, quote, send } from "../upload.ts";
import { PATH_DRAG } from "./Files.tsx";
import { NAME } from "../name.ts";

const TAB_DRAG = "application/x-herdr-tab";

// -- Chat | Terminal per pane (chat mode)
// A pane shows the view it was left on (web/chat/prefs.ts paneViews, kept per chatKey = host + address, across
// reloads); never chosen: Chat for an agent, Terminal for a plain terminal (fixed when the pane first shows, so
// a shell that starts an agent does not flip under the person typing). Plain terminals can switch to Chat too
// (its feed says it is unavailable). The view each shown pane is on is kept here for App (KeyBar, Ctrl/Cmd+J).

export type ViewKind = "chat" | "terminal";
const shownViews = new Map<string, ViewKind>();
const viewSubs = new Set<() => void>();
const emitViews = () => {
  for (const fn of viewSubs) fn();
};
function reportView(address: string, view: ViewKind | null) {
  if ((shownViews.get(address) ?? null) === view) return;
  if (view) shownViews.set(address, view);
  else shownViews.delete(address);
  emitViews();
}

/** The view a shown pane is on (undefined = not shown). */
export function usePaneView(address?: string): ViewKind | undefined {
  return useSyncExternalStore(
    (fn) => (viewSubs.add(fn), () => void viewSubs.delete(fn)),
    () => (address ? shownViews.get(address) : undefined),
    () => undefined,
  );
}

export const paneKey = (address: string) => chatKey(WEB_PROFILE_ID, address);

/** Shows a pane on Chat or Terminal, remembered for it. */
export function setPaneView(address: string, view: ViewKind) {
  rememberPaneView(paneKey(address), view);
}

export function togglePaneView(address: string) {
  setPaneView(address, shownViews.get(address) === "chat" ? "terminal" : "chat");
}

/** The page is on screen (not a hidden tab / minimized window). */
function useDocVisible(): boolean {
  return useSyncExternalStore(
    (fn) => (document.addEventListener("visibilitychange", fn), () => document.removeEventListener("visibilitychange", fn)),
    () => document.visibilityState === "visible",
    () => true,
  );
}

// -- keyboard (chat mode)
// Mac: Cmd+K = Search all agents, Cmd+J = Chat <-> Terminal on the focused pane, Cmd+Shift+O = New agent.
// Linux / Windows: Ctrl+Shift+K / Ctrl+Shift+J / Ctrl+Shift+O, and plain Ctrl+K / Ctrl+J while no terminal has the
// focus (a terminal needs Ctrl+K = kill line, Ctrl+J = newline: never taken from it). Ctrl+Shift works on a Mac
// too. Caught on window in the capture phase, so xterm never sees them. (Chrome may keep Ctrl+Shift+J for
// DevTools on some systems: the pane header's Chat | Terminal and plain Ctrl+J outside the terminal still work.)

export const IS_MAC = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
export const KEYS = IS_MAC ? { search: "⌘K", toggle: "⌘J", newAgent: "⌘⇧O" } : { search: "Ctrl+Shift+K", toggle: "Ctrl+Shift+J", newAgent: "Ctrl+Shift+O" };

export function useChatKeys(act: { search: () => void; toggle: () => void; newAgent: () => void }) {
  const ref = useRef(act);
  ref.current = act;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.altKey || e.repeat) return;
      const which = e.code === "KeyK" ? "search" : e.code === "KeyJ" ? "toggle" : e.code === "KeyO" ? "newAgent" : null;
      if (!which) return;
      const inTerminal = !!(document.activeElement as HTMLElement | null)?.closest?.(".xterm");
      const cmd = IS_MAC && e.metaKey && !e.ctrlKey;
      const ctrlShift = e.ctrlKey && e.shiftKey && !e.metaKey;
      const ctrlPlain = !IS_MAC && e.ctrlKey && !e.shiftKey && !e.metaKey && !inTerminal;
      const ok = which === "newAgent" ? (cmd && e.shiftKey) || ctrlShift : (cmd && !e.shiftKey) || ctrlShift || ctrlPlain;
      if (!ok) return;
      e.preventDefault();
      e.stopPropagation();
      ref.current[which]();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}

/** Closing a tab ends its terminals (and its agents): asked first, as the Herdr app does. */
async function closeTab(space: Space, t: Tab) {
  const last = space.tabs.length === 1;
  const msg = `Close tab "${t.name}"? Its terminals end${t.program?.agent ? `, and ${t.program.name} stops` : ""}.${last ? `\nIt is the last tab: the space "${space.name}" closes too.` : ""}`;
  if (!confirm(msg)) return;
  await herdrDo("tab.close", { id: t.id, confirmed: true });
}

export function TabBar({ space, active, onSelect, onMenu, files, onFiles, folder }: { space?: Space; active?: Tab; onSelect: (id: string) => void; onMenu: () => void; files: boolean; onFiles: () => void; /** the focused pane's folder (New agent starts there) */ folder?: string }) {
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
      {space && <NewTab space={space} onMade={onSelect} folder={folder} />}
      {/* only with a tab open: with nothing selected it would list herdr-web's own machine (the container) */}
      {space && active && <button className={`panel-btn${files ? " on" : ""}`} title="Files in the pane's folder" onClick={onFiles}><FolderOpen size={14} />Files</button>}
    </div>
  );
}

/** New tab: a terminal (the space machine's shell), shown here; the Herdr app's view stays. Right-click or
 *  long-press the + = a menu (New terminal, New agent, Search all agents); the robot next to it = New agent. */
function NewTab({ space, onMade, folder }: { space: Space; onMade: (tab: string) => void; folder?: string }) {
  const make = async () => {
    const made = await herdrDo("tab.new", { space: space.id, focus: false });
    if (made?.tab) onMade(made.tab);
  };
  const agent = () => openNewAgent({ machine: space.machine, space: space.id, folder });
  const menu = () =>
    sheet({
      title: space.name,
      actions: [
        { label: "New terminal", icon: Plus, onPress: make },
        { label: "New agent…", icon: Bot, hint: KEYS.newAgent, onPress: agent },
        { label: "Search all agents", icon: TextSearch, hint: KEYS.search, onPress: openSearch },
      ],
    });
  return (
    <>
      <Tap className="icon-btn" title="New terminal (right-click: more)" label="New terminal" scale={0.9} onPress={make} onLongPress={menu}><Plus size={16} /></Tap>
      <button className="icon-btn chat-new-btn" title={`New agent (${KEYS.newAgent})`} onClick={agent}><Bot size={15} /></button>
    </>
  );
}

/** A tab's splits: rows lay children side by side, columns stack them, sized by weight. */
export function PaneTree({ node, world, focused, onFocus, swap, shown = true, onFiles }: { node: LayoutNode; world: World; focused?: string; onFocus: (id: string) => void; swap?: boolean; /** this tab is the one on screen */ shown?: boolean; /** open the Files panel (on the focused pane's folder) */ onFiles?: () => void }) {
  // drag-to-swap only when the tab has another pane to swap with
  swap ??= countPanes(node) > 1;
  if (node.terminal) {
    const pane = paneById(world, node.terminal);
    const agent = pane && world.agents.find((a) => a.address === pane.id);
    return (
      <div className="split-cell" style={{ flexGrow: node.weight }}>
        {pane ? <PaneView pane={pane} agent={agent} paneId={node.id} focused={pane.id === focused} onFocus={() => onFocus(pane.id)} swap={swap} shown={shown} onFiles={onFiles} /> : <div className="pane missing">Terminal {node.terminal} is gone.</div>}
      </div>
    );
  }
  return (
    <div className={`split ${node.type === "column" ? "col" : "row"}`} style={{ flexGrow: node.weight }}>
      {node.children?.map((c) => <PaneTree key={c.id} node={c} world={world} focused={focused} onFocus={onFocus} swap={swap} shown={shown} onFiles={onFiles} />)}
    </div>
  );
}

const countPanes = (n: LayoutNode): number => (n.terminal ? 1 : (n.children ?? []).reduce((a, c) => a + countPanes(c), 0));

const PANE_DRAG = "application/x-herdr-pane";

function PaneView({ pane, agent, paneId, focused, onFocus, swap, shown, onFiles }: { pane: Pane; agent?: Agent; paneId: string; focused: boolean; onFocus: () => void; swap: boolean; shown: boolean; onFiles?: () => void }) {
  const [drag, setDrag] = useState(0);
  const [swapOver, setSwapOver] = useState(false);
  const [pathOver, setPathOver] = useState(false);
  const [job, setJob] = useState<{ label: string; pct: number; error?: string } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const machine = pane.id.includes("/") ? pane.id.split("/")[0] : "this computer";

  // chat mode: Chat | Terminal (see "Chat | Terminal per pane" above)
  const key = paneKey(pane.id);
  const isAgent = !!agent || !!pane.program?.agent;
  const [first, setFirst] = useState<{ id: string; view: ViewKind }>(() => ({ id: pane.id, view: isAgent ? "chat" : "terminal" }));
  // drag-swap can hand this cell another terminal: its own first view
  if (first.id !== pane.id) setFirst({ id: pane.id, view: isAgent ? "chat" : "terminal" });
  const remembered = usePrefs().paneViews[key];
  const view: ViewKind = remembered ?? (first.id === pane.id ? first.view : isAgent ? "chat" : "terminal");
  const onChat = view === "chat";
  // each view is mounted on its first visit and kept (hidden), so switching back is instant
  const visited = useRef({ id: pane.id, chat: false, terminal: false });
  if (visited.current.id !== pane.id) visited.current = { id: pane.id, chat: false, terminal: false };
  visited.current[view] = true;
  const session = useCoreSession();
  const coreWorld = useCoreWorld();
  const coreAgent = coreWorld.agents.find((a) => a.address === pane.id) ?? agent;
  const docVisible = useDocVisible();
  const active = onChat && shown && docVisible;

  useEffect(() => {
    reportView(pane.id, view);
    return () => reportView(pane.id, null);
  }, [pane.id, view]);
  // on Chat, the hidden terminal must not keep the keyboard
  useEffect(() => {
    if (onChat) liveTerminals.get(pane.id)?.blur();
  }, [onChat, pane.id]);
  // looking at a finished turn marks it seen everywhere (the Herdr app, Sac Herd, the sidebar): it stops being Done
  const unseen = active && agent?.status === "done" && !agent.read;
  useEffect(() => {
    if (unseen) session?.markSeen(pane.id).catch(() => {});
  }, [unseen, session, pane.id]);

  // spoken words go into this pane's terminal as typed text (no Enter); on Chat into the message box
  const onChatRef = useRef(onChat);
  onChatRef.current = onChat;
  const voice = useVoice((text) => (onChatRef.current ? insertIntoDraft(key, text) : liveTerminals.get(pane.id)?.paste(text)));
  // a drag the composer swallowed (stopPropagation) must not leave the drop zone up for later
  useEffect(() => setDrag(0), [onChat]);

  // upload, then paste the paths (no Enter) so the agent sees them; the person finishes the message.
  // On Chat the paths go into the message box (the composer's own attach handles what is dropped on it)
  const deliver = async (items: Item[]) => {
    if (!items.length) return;
    onFocus();
    setJob({ label: "", pct: 0 });
    try {
      const paths = await send(pane.id, items, (p) => setJob(p));
      if (onChatRef.current) insertIntoDraft(key, paths.map(quote).join(" "));
      else {
        const t = liveTerminals.get(pane.id);
        t?.paste(paths.map(quote).join(" ") + " ");
        t?.focus();
      }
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
    if (onChat) return insertIntoDraft(key, quote(path));
    const t = liveTerminals.get(pane.id);
    t?.paste(quote(path) + " ");
    t?.focus();
  };

  const show = (v: ViewKind) => {
    onFocus();
    setPaneView(pane.id, v);
  };
  const menu = () =>
    sheet({
      title: pane.title,
      message: `${pane.cwd}${pane.id.includes("/") ? ` on ${machine}` : ""}`,
      actions: [
        onChat ? { label: "Show the terminal", icon: SquareTerminal, hint: KEYS.toggle, onPress: () => show("terminal") } : { label: "Show as chat", icon: MessagesSquare, hint: KEYS.toggle, onPress: () => show("chat") },
        ...(isAgent
          ? [
              { label: "Search in this chat", icon: Search, onPress: () => (show("chat"), setSearching(key, true)) },
              { label: "Search all agents", icon: TextSearch, hint: KEYS.search, onPress: openSearch },
              { label: "Resume a session…", icon: History, onPress: () => (show("chat"), openResume(pane.id)) },
            ]
          : [{ label: "Search all agents", icon: TextSearch, hint: KEYS.search, onPress: openSearch }]),
        ...(onFiles ? [{ label: "Files in this folder", icon: FolderOpen, onPress: () => (onFocus(), onFiles()) }] : []),
        { label: "New agent here…", icon: Bot, hint: KEYS.newAgent, onPress: () => openNewAgent({ machine: pane.id.includes("/") ? pane.id.split("/")[0]! : null, folder: pane.path }) },
      ],
    });

  return (
    <div
      className={`pane${focused ? " focus" : ""}${swapOver ? " swap-target" : ""}`}
      onMouseDown={onFocus}
      onDropCapture={() => (setDrag(0), setPathOver(false))}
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
        // on Chat, a drop the composer already took (attach chips) is left to it
        if (e.defaultPrevented) return;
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
      // a pasted screenshot or file goes to the agent's machine; pasted text stays the terminal's.
      // On Chat the composer handles its own pastes (attach chips): left alone here
      onPasteCapture={(e) => {
        if (onChat || !e.clipboardData.files.length) return;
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
        {(isAgent || onChat) && (
          <span className="chat-pane-seg" role="tablist">
            <button role="tab" aria-selected={onChat} className={onChat ? "on" : ""} title={`Chat (${KEYS.toggle})`} onClick={() => show("chat")}><MessagesSquare size={12} /><span>Chat</span></button>
            <button role="tab" aria-selected={!onChat} className={onChat ? "" : "on"} title={`Terminal (${KEYS.toggle})`} onClick={() => show("terminal")}><SquareTerminal size={12} /><span>Terminal</span></button>
          </span>
        )}
        {!onChat && <button className="pane-btn" title="Load more history" onClick={() => toast(loadMoreHistory(pane.id))}><History size={14} /></button>}
        {voiceAvailable() && (
          <button className={`pane-btn${voice.on ? " rec" : ""}`} title={voice.on ? "Stop listening" : `Speak: words are typed ${onChat ? "into the message" : "here"} (no Enter)`} onClick={() => (onFocus(), voice.toggle())}>
            {voice.on ? <MicOff size={14} /> : <Mic size={14} />}
          </button>
        )}
        {!onChat && <button className="pane-btn" title={`Send files to ${machine}`} onClick={() => picker.current?.click()}><Paperclip size={14} /></button>}
        <button className="pane-btn" title="More" onClick={menu}><Ellipsis size={14} /></button>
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
        {visited.current.terminal && (
          <div className={`chat-pane-term${onChat ? " off" : ""}`}>
            <Terminal address={pane.id} focused={focused && !onChat} />
          </div>
        )}
        {visited.current.chat && (
          <div className={`chat-pane-chat${onChat ? "" : " off"}`}>
            {session ? (
              <ChatView session={session} address={pane.id} agent={coreAgent} folder={pane.path || undefined} onOpenTerminal={() => show("terminal")} active={active} />
            ) : (
              <div className="chat-pane-boot"><ChatSpinner size={14} color="var(--dim)" /></div>
            )}
          </div>
        )}
        {drag > 0 && !onChat && <div className="drop-zone">Drop to send to {machine}</div>}
        {pathOver && <div className="drop-zone">Drop to {onChat ? "add the path to the message" : "type the path"}</div>}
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
