// Ported from herdr-app src/app/agent-new.tsx (a screen there, a modal here; same behaviour).
// New agent: where (machine, space), the folder (one in use, typed, or browsed on the machine), the program, and
// an optional first prompt. session.startAgent, then App opens the new pane when herdr-web's world has it
// (Chat for Claude Code / Codex, Terminal for Resume and Shell, as the app does).
// Open with openNewAgent({machine, space, folder}) (Ctrl/Cmd+Shift+O = the focused pane's, the tab bar's
// New agent button, right-click / long-press the +); mounted once in web/App.tsx.
// herdr-web has one host (this server's core), so the app's host chips are left out. Machines, spaces and
// folders come from herdr-web's own world (same ids as the core's), already ordered and filtered like the
// sidebar (HERDR_WEB_LOCAL=0 hides this computer).
import { Check, CornerLeftUp, Folder, FolderOpen, FolderSearch, Plus, X } from "lucide-react";
import { type ReactNode, useEffect, useState, useSyncExternalStore } from "react";
import type { FileEntry, HerdrSession } from "../core/contract";
import type { Program, Space, World } from "../types";
import { ProgramIcon, spaceFill } from "../components/bits";
import { baseName, parentPath } from "./format";
import { Button, IconButton, Spinner } from "./kit";
import { overlayOpen } from "./overlay";
import { useCoreSession } from "./session";
import "./pane-chat.css";

type Kind = "claude" | "claude-resume" | "codex" | "shell";
const CLAUDE: Program = { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true };
const PROGRAMS: { kind: Kind; title: string; sub: string; program: Program }[] = [
  { kind: "claude", title: "Claude Code", sub: "A new session", program: CLAUDE },
  { kind: "claude-resume", title: "Resume", sub: "A past session", program: CLAUDE },
  { kind: "codex", title: "Codex", sub: "A new session", program: { key: "codex", name: "Codex", icon: "codex.svg", agent: true } },
  { kind: "shell", title: "Shell", sub: "Just a terminal", program: { key: "shell", name: "Shell", icon: "shell.svg", tint: true } },
];

// -- open / closed, with where it was opened from

export type NewAgentOpts = { machine?: string | null; space?: string; folder?: string };
let request: (NewAgentOpts & { n: number }) | null = null;
let n = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

export function openNewAgent(opts: NewAgentOpts = {}) {
  request = { ...opts, n: ++n };
  emit();
}

export function closeNewAgent() {
  if (!request) return;
  request = null;
  emit();
}

export const useNewAgentOpen = () => useSyncExternalStore(subscribe, () => request, () => null);

/** Folders in use on this machine: the picked space's first, then the rest, each once. */
function recentFolders(world: World, machine: string | null, space: Space | undefined) {
  const inSpace = new Set(space?.tabs.map((tab) => tab.id));
  const here = world.panes.filter((p) => machineOf(p.id) === machine && p.path);
  const seen = new Set<string>();
  return [...here.filter((p) => inSpace.has(p.tab)), ...here.filter((p) => !inSpace.has(p.tab))].flatMap((p) => (seen.has(p.path) ? [] : (seen.add(p.path), [{ path: p.path, cwd: p.cwd }]))).slice(0, 6);
}

/** the machine a terminal address is on: "server-1/t7" -> "server-1", "t7" -> null (the host itself) */
const machineOf = (address: string) => (address.includes("/") ? address.split("/")[0]! : null);

/**
 * The New agent dialog. `world` = herdr-web's world; `onStarted(address, view)` = the new terminal's address
 * and the view to show it on (App focuses it once its world has it).
 */
export function NewAgent({ world, onStarted }: { world: World; onStarted: (address: string, view: "chat" | "terminal") => void }) {
  const req = useNewAgentOpen();
  if (!req) return null;
  return <NewAgentBody key={req.n} world={world} opts={req} onStarted={onStarted} />;
}
export default NewAgent;

function NewAgentBody({ world, opts, onStarted }: { world: World; opts: NewAgentOpts; onStarted: (address: string, view: "chat" | "terminal") => void }) {
  const session = useCoreSession();
  const machines = world.machines.filter((m) => m.connected);
  const label = (name: string | null) => (name === null ? machines.find((m) => m.name === null)?.label || "This computer" : name);

  const [where, setWhere] = useState<{ machine: string | null; space?: string }>(() => {
    const space = world.spaces.find((x) => x.id === opts.space);
    if (space) return { machine: space.machine, space: space.id };
    if (opts.machine !== undefined) return { machine: opts.machine };
    return { machine: machines[0]?.name ?? null };
  });
  const machine = machines.some((m) => m.name === where.machine) ? where.machine : (machines[0]?.name ?? null);
  const spaces = world.spaces.filter((x) => x.machine === machine);
  const space = spaces.find((x) => x.id === where.space);
  const recent = recentFolders(world, machine, space);

  // null = not touched: the folder it was opened from, else the first in use
  const [typed, setTyped] = useState<string | null>(opts.folder && (opts.machine === undefined || opts.machine === machine) ? opts.folder : null);
  const folder = typed ?? recent[0]?.path ?? "";
  const [kind, setKind] = useState<Kind>("claude");
  const [first, setFirst] = useState("");
  const [browsing, setBrowsing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pickWhere = (next: { machine: string | null; space?: string }) => {
    setWhere(next);
    // another machine has other folders
    if (next.machine !== machine) {
      setTyped(null);
      setBrowsing(null);
    }
  };

  const takesPrompt = kind === "claude" || kind === "codex";
  const ready = !!session && world.connected && machines.length > 0 && folder.trim().length > 0;

  const start = async () => {
    if (!session || !ready || busy) return;
    setBusy(true);
    setError("");
    try {
      if (typeof (session as Partial<HerdrSession>).startAgent !== "function") throw new Error("This build cannot start agents yet.");
      const address = await session.startAgent({ space: space?.id, machine, folder: folder.trim(), program: kind, prompt: takesPrompt && first.trim() ? first.trim() : undefined });
      closeNewAgent();
      onStarted(address, kind === "shell" || kind === "claude-resume" ? "terminal" : "chat");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  // Esc closes (unless a sheet / dialog above it owns it); Ctrl/Cmd+Enter starts (the box's onKeyDown)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (overlayOpen()) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeNewAgent();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="chat-modal" onMouseDown={(e) => e.target === e.currentTarget && !busy && closeNewAgent()}>
      <div
        className="chat-modal-box"
        role="dialog"
        aria-modal="true"
        aria-label="New agent"
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            start();
          }
        }}
      >
        <div className="chat-modal-head">
          <span className="flex1">New agent</span>
          <IconButton icon={X} label="Close" onPress={closeNewAgent} />
        </div>
        <div className="chat-new-body">
          <div className="chat-new-title">Where</div>
          {machines.length > 1 && (
            <div className="chat-new-chips" style={{ marginBottom: 2 }}>
              {machines.map((m) => (
                <Chip key={m.name ?? ""} on={m.name === machine} label={label(m.name)} left={<span className="chat-new-dot" />} onPress={() => pickWhere({ machine: m.name })} />
              ))}
            </div>
          )}
          {machines.length === 0 && <div className="chat-new-note">{world.connected ? "No machine is online." : "Not connected to herdr-core yet."}</div>}

          {machines.length > 0 && (
            <>
              <div className="chat-new-label">Space{machines.length === 1 ? ` on ${label(machine)}` : ""}</div>
              <div className="chat-new-chips">
                <Chip on={!space} label="New space" left={<Plus size={14} strokeWidth={2.4} />} onPress={() => pickWhere({ machine })} />
                {spaces.map((x) => (
                  <Chip key={x.id} on={x.id === space?.id} label={x.name} left={<span className="chat-new-swatch" style={{ background: spaceFill(x.color) }} />} onPress={() => pickWhere({ machine, space: x.id })} />
                ))}
              </div>
            </>
          )}

          <div className="chat-new-title">Folder</div>
          {browsing !== null && session ? (
            <Browser session={session} machine={machine} dir={browsing} onDir={setBrowsing} onUse={(path) => (setTyped(path), setBrowsing(null))} onCancel={() => setBrowsing(null)} />
          ) : (
            <>
              <input className="chat-new-input mono" placeholder="/home/you/project" value={folder} onChange={(e) => setTyped(e.target.value)} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
              <div className="chat-new-card">
                {recent.map((r) => (
                  <div key={r.path} className="chat-new-row" onClick={() => setTyped(r.path)}>
                    <Folder size={17} color="var(--muted)" />
                    <div className="chat-new-row-main">
                      <div className="chat-new-row-title">{baseName(r.path)}</div>
                      <div className="chat-new-row-sub">{r.cwd || r.path}</div>
                    </div>
                    {r.path === folder && <Check size={17} color="var(--accent)" strokeWidth={2.4} />}
                  </div>
                ))}
                <div className="chat-new-row accent" onClick={() => session && machines.length > 0 && setBrowsing(folder.trim() || recent[0]?.path || "/")}>
                  <FolderSearch size={17} />
                  <div className="chat-new-row-title">Browse on {machines.length ? label(machine) : "the machine"}…</div>
                </div>
              </div>
            </>
          )}

          <div className="chat-new-title">Program</div>
          <div className="chat-new-grid" role="radiogroup">
            {PROGRAMS.map((p) => (
              <button key={p.kind} type="button" role="radio" aria-checked={p.kind === kind} className={`chat-new-tile${p.kind === kind ? " on" : ""}`} onClick={() => setKind(p.kind)}>
                <ProgramIcon program={p.program} />
                <div className="chat-new-tile-main">
                  <div className="chat-new-tile-title">{p.title}</div>
                  <div className="chat-new-tile-sub">{p.sub}</div>
                </div>
              </button>
            ))}
          </div>

          {takesPrompt && (
            <>
              <div className="chat-new-title">First prompt (optional)</div>
              <textarea className="chat-new-input" placeholder="What should it work on?" value={first} onChange={(e) => setFirst(e.target.value)} />
            </>
          )}
          {!!error && <div className="chat-new-error">{error}</div>}
        </div>
        <div className="chat-new-foot">
          <span className="hint">{!session ? "Starting the session…" : "Ctrl/Cmd+Enter starts it"}</span>
          <Button label="Cancel" kind="ghost" small onPress={closeNewAgent} />
          <Button label={kind === "shell" ? "Open the shell" : kind === "claude-resume" ? "Open and resume" : "Start the agent"} kind="accent" small onPress={start} busy={busy} disabled={!ready} />
        </div>
      </div>
    </div>
  );
}

function Chip({ label, on, left, onPress }: { label: string; on: boolean; left?: ReactNode; onPress: () => void }) {
  return (
    <button type="button" role="radio" aria-checked={on} className={`chat-new-chip${on ? " on" : ""}`} onClick={onPress}>
      {left}
      <span>{label}</span>
    </button>
  );
}

/** The machine's folders, one level at a time: click one to go in, "Use this folder" to take the one shown. */
function Browser({ session, machine, dir, onDir, onUse, onCancel }: { session: HerdrSession; machine: string | null; dir: string; onDir: (dir: string) => void; onUse: (dir: string) => void; onCancel: () => void }) {
  const [listing, setListing] = useState<{ dir: string; folders: FileEntry[]; error: string | null } | null>(null);
  const folders = listing?.dir === dir ? listing.folders : null;
  const error = listing?.dir === dir ? listing.error : null;

  useEffect(() => {
    let stop = false;
    session.ls(machine, dir).then(
      (list) => !stop && setListing({ dir, folders: list.filter((e) => e.dir && !e.name.startsWith(".")).sort((a, b) => a.name.localeCompare(b.name)), error: null }),
      (e) => !stop && setListing({ dir, folders: [], error: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      stop = true;
    };
  }, [session, machine, dir]);

  return (
    <>
      <div className="chat-new-card" style={{ marginTop: 0 }}>
        <div className="chat-new-crumb">
          <FolderOpen size={15} />
          <span>{dir}</span>
          {!folders && <Spinner size={13} color="var(--dim)" />}
        </div>
        <div className="chat-new-browse">
          {dir !== "/" && (
            <div className="chat-new-row" onClick={() => onDir(parentPath(dir))}>
              <CornerLeftUp size={16} color="var(--muted)" />
              <div className="chat-new-row-title" style={{ color: "var(--muted)" }}>Up</div>
            </div>
          )}
          {folders?.map((e) => (
            <div key={e.path} className="chat-new-row" onClick={() => onDir(e.path)}>
              <Folder size={17} color="var(--muted)" />
              <div className="chat-new-row-main">
                <div className="chat-new-row-title">{e.name}</div>
              </div>
            </div>
          ))}
          {!!error && <div className="chat-new-note" style={{ color: "var(--blocked)" }}>{error}</div>}
          {folders && !error && folders.length === 0 && <div className="chat-new-note">No folders in here.</div>}
        </div>
      </div>
      <div className="chat-new-browse-buttons">
        <Button label="Cancel" kind="ghost" small onPress={onCancel} />
        <Button label="Use this folder" kind="solid" small onPress={() => onUse(dir)} />
      </div>
    </>
  );
}
