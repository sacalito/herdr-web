import { Check, ChevronDown, ChevronRight, KeyRound, LogOut, MailBadge, Monitor, Play, Plus, Server, Settings, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { useSelection } from "../state.ts";
import type { Agent, Status, World } from "../types.ts";
import { herdrDo, toast } from "../actions.ts";
import { allowNotifications, disablePush, enablePush, playSound, pushSupported, setPrefs, testPush, usePrefs } from "../alerts.ts";
import { LANGS, setVoiceLang, voiceAvailable, voiceLang } from "../voice.ts";
import { NAME } from "../name.ts";
import { CHOICES, choice, setChoice, THEMES, useTheme } from "../theme.ts";
import { Editable, ProgramIcon, StatusMark, copyText, duration, spaceFill, useNow } from "./bits.tsx";

type Sel = ReturnType<typeof useSelection>;

export function Sidebar({ world, sel }: { world: World; sel: Sel }) {
  const [split, listsRef, startSplit, sizing] = useSplit();
  return (
    <aside className="sidebar">
      <div className="brand">
        <div className="brand-name">
          <img src="/herdr/logo.png" alt="" draggable={false} />
          {NAME}
        </div>
        <button className="brand-logout" onClick={signOut}>Log out</button>
      </div>
      <div className="sidebar-lists" ref={listsRef} style={{ ["--split" as string]: split }}>
        <SpacesList world={world} sel={sel} />
        <div className={`lists-grip${sizing ? " on" : ""}`} onPointerDown={startSplit} onDoubleClick={() => startSplit(null)} title="Drag to resize" />
        <AgentsList world={world} sel={sel} />
      </div>
      <div className="footer">
        <SettingsButton />
        <AddMachine />
      </div>
    </aside>
  );
}

// Spaces / Agents boundary, dragged like the Herdr app's (each at least 90 px, half each by default,
// double-click = back to half). Saved per browser as Spaces' share of the height.
const SPLIT_KEY = "herdr-web.sidebar-split";
const MIN_LIST = 90;
function useSplit(): [number, React.RefObject<HTMLDivElement | null>, (e: React.PointerEvent | null) => void, boolean] {
  const [split, setSplit] = useState(() => {
    try {
      const v = Number(localStorage.getItem(SPLIT_KEY));
      return v > 0 && v < 1 ? v : 0.5;
    } catch {
      return 0.5;
    }
  });
  const [dragging, setDragging] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const save = (v: number) => {
    try {
      localStorage.setItem(SPLIT_KEY, String(v));
    } catch {}
  };
  const start = (e: React.PointerEvent | null) => {
    if (!e) return setSplit(0.5), save(0.5);
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    e.preventDefault();
    let v = split;
    setDragging(true);
    document.body.classList.add("resizing-row");
    const move = (m: PointerEvent) => {
      const y = Math.min(box.height - MIN_LIST, Math.max(MIN_LIST, m.clientY - box.top));
      v = box.height > 2 * MIN_LIST ? y / box.height : 0.5;
      setSplit(v);
    };
    const up = () => {
      setDragging(false);
      document.body.classList.remove("resizing-row");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      save(v);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };
  return [split, ref, start, dragging];
}

async function signOut() {
  await fetch("/api/logout", { method: "POST" }).catch(() => {});
  location.reload();
}

function useFolded<T>() {
  const [folded, setFolded] = useState<Set<T>>(new Set());
  const toggle = (k: T) =>
    setFolded((f) => {
      const n = new Set(f);
      n.has(k) ? n.delete(k) : n.add(k);
      return n;
    });
  return [folded, toggle] as const;
}

/** The Herdr app's git tail: repo and branch, leaving out what the name or main/master already says. */
function gitTail(name: string, git: { repo?: string; branch?: string }) {
  const same = (a?: string) => !!a && a.toLowerCase() === name.toLowerCase();
  const branch = !git.branch || same(git.branch) || git.branch === "main" || git.branch === "master" ? "" : git.branch;
  const repo = same(git.repo) ? "" : git.repo ?? "";
  return [repo, branch].filter(Boolean).join(" · ");
}

const SPACE_DRAG = "application/x-herdr-space";
const MACHINE_DRAG = "application/x-herdr-machine";

/** Machine order in the sidebar (drag a machine row onto another): the remote names, saved on the server. */
async function moveMachine(world: World, name: string, to: string) {
  const names = world.machines.flatMap((m) => (m.name ? [m.name] : []));
  const from = names.indexOf(name);
  const at = names.indexOf(to);
  if (from < 0 || at < 0 || from === at) return;
  names.splice(from, 1);
  names.splice(at, 0, name);
  try {
    const r = await fetch("/api/machine-order", { method: "POST", body: JSON.stringify({ order: names }) });
    if (!r.ok) toast(`Move machine: HTTP ${r.status}`);
  } catch (e: any) {
    toast(`Move machine: ${e.message}`);
  }
}

/** This computer's display name (kept by the server; "" = "This computer"). */
async function renameLocal(name: string) {
  try {
    const r = await fetch("/api/local-name", { method: "POST", body: JSON.stringify({ name: name === "This computer" ? "" : name }) });
    if (!r.ok) toast(`Rename: HTTP ${r.status}`);
  } catch (e: any) {
    toast(`Rename: ${e.message}`);
  }
}

/** A remote machine's name (hc machine.rename; only this server's name for it). */
async function renameMachine(sel: Sel, name: string, to: string) {
  if (!to) return;
  try {
    const r = await fetch("/api/machine-rename", { method: "POST", body: JSON.stringify({ name, to }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) return toast(`Rename ${name}: ${j.error ?? `HTTP ${r.status}`}`);
    sel.renameMachine(name, to);
  } catch (e: any) {
    toast(`Rename ${name}: ${e.message}`);
  }
}

/** A new space with a shell, on a machine (null = this computer); shown here, the Herdr app's view stays. */
async function newSpace(sel: Sel, machine: string | null) {
  const made = await herdrDo("space.new", { machine: machine ?? "", focus: false });
  if (made?.space) sel.selectSpace(made.space);
}

function SpacesList({ world, sel }: { world: World; sel: Sel }) {
  const [folded, toggle] = useFolded<string>();
  const [drag, setDrag] = useState<{ id: string; machine: string | null } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [mdrag, setMdrag] = useState<string | null>(null);
  const [mover, setMover] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  return (
    <section className="block spaces">
      <div className="block-head spaces-head">
        Spaces
      </div>
      <div className="scroll">
        {world.machines.map((m) => {
          const key = m.name ?? "local";
          const open = !folded.has(key);
          const spaces = world.spaces.filter((s) => s.machine === m.name);
          const mfrom = mdrag ? world.machines.findIndex((x) => x.name === mdrag) : -1;
          const mindex = world.machines.indexOf(m);
          const mtarget = mdrag && m.name && mdrag !== m.name && mover === m.name;
          return (
            <div key={key}>
              <div
                className={`machine${mdrag && mdrag === m.name ? " dragging" : ""}`}
                onClick={() => toggle(key)}
                draggable={!!m.name}
                onDragStart={(e) => {
                  if (!m.name) return;
                  e.dataTransfer.setData(MACHINE_DRAG, m.name);
                  e.dataTransfer.effectAllowed = "move";
                  setMdrag(m.name);
                }}
                onDragEnd={() => (setMdrag(null), setMover(null))}
                onDragOver={(e) => {
                  if (!mdrag || !m.name) return;
                  e.preventDefault();
                  setMover(m.name);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (mdrag && m.name && mdrag !== m.name) moveMachine(world, mdrag, m.name);
                  setMdrag(null);
                  setMover(null);
                }}
                onContextMenu={(e) => {
                  if (!m.name) return;
                  e.preventDefault();
                  setMenu({ name: m.name, x: e.clientX, y: e.clientY });
                }}
              >
                {mtarget && <div className={`drop-line ${mfrom < mindex ? "below" : "above"}`} />}
                {m.name ? <Server size={13} /> : <Monitor size={13} />}
                {m.name ? (
                  <Editable className="flex1 truncate" value={m.name} onSave={(to) => renameMachine(sel, m.name!, to)} />
                ) : (
                  <Editable className="flex1 truncate" value={m.label ?? "This computer"} onSave={renameLocal} />
                )}
                {m.connected && (
                  <span className="machine-add" title={`New space on ${m.name ?? "this computer"}`} onClick={(e) => (e.stopPropagation(), newSpace(sel, m.name))}><Plus size={12} /></span>
                )}
                <span className="dot6" style={{ background: m.connected ? "var(--ansi2)" : "var(--dim)" }} />
                {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
              </div>
              {open &&
                spaces.map((s) => {
                  const index = world.spaces.indexOf(s);
                  const from = drag ? world.spaces.findIndex((x) => x.id === drag.id) : -1;
                  const target = drag && drag.machine === s.machine && drag.id !== s.id && over === s.id;
                  return (
                    <div
                      key={s.id}
                      className={`space${s.id === sel.space?.id ? " on" : ""}${drag?.id === s.id ? " dragging" : ""}`}
                      onClick={() => sel.selectSpace(s.id)}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData(SPACE_DRAG, s.id);
                        e.dataTransfer.effectAllowed = "move";
                        setDrag({ id: s.id, machine: s.machine });
                      }}
                      onDragEnd={() => (setDrag(null), setOver(null))}
                      onDragOver={(e) => {
                        if (!drag || drag.machine !== s.machine) return;
                        e.preventDefault();
                        setOver(s.id);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (drag && drag.machine === s.machine && drag.id !== s.id) herdrDo("space.move", { id: drag.id, to: s.id });
                        setDrag(null);
                        setOver(null);
                      }}
                    >
                      {target && <div className={`drop-line ${from < index ? "below" : "above"}`} />}
                      <span className="avatar" style={{ background: spaceFill(s.color) }}>{[...s.name][0]?.toUpperCase() ?? "?"}</span>
                      <Editable className="space-name truncate" value={s.name} onSave={(name) => herdrDo("space.rename", { id: s.id, name })} />
                      <span className="space-git"><span className="truncate">{gitTail(s.name, s.git)}</span></span>
                    </div>
                  );
                })}
            </div>
          );
        })}
      </div>
      {menu && <MachineMenu {...menu} onClose={() => setMenu(null)} />}
    </section>
  );
}

/** A right-click menu at x, y; closes on a click outside or Escape. */
export function ContextMenu({ x, y, onClose, children }: { x: number; y: number; onClose: () => void; children: React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [onClose]);
  return (
    <div className="menu context" ref={box} style={{ left: x, top: y }}>
      {children}
    </div>
  );
}

/** Right-click on a machine: remove it (hc machine rm). Its terminals keep running there. */
function MachineMenu({ name, x, y, onClose }: { name: string; x: number; y: number; onClose: () => void }) {
  const remove = async () => {
    onClose();
    if (!confirm(`Remove ${name}?\nIts terminals and agents keep running there, but its spaces leave this list. Add it again to get them back.`)) return;
    try {
      const r = await fetch("/api/machine-rm", { method: "POST", body: JSON.stringify({ name }) });
      const j = await r.json();
      if (!r.ok) toast(`Remove ${name}: ${j.error}`);
    } catch (e: any) {
      toast(`Remove ${name}: ${e.message}`);
    }
  };
  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <button className="menu-row danger" onClick={remove}><Trash2 size={13} /><span className="flex1">Remove machine</span></button>
    </ContextMenu>
  );
}

/** Right-click on an agent: mark its finished turn unread (back to Done), as if nobody had looked. */
function AgentMenu({ agent, x, y, onClose }: { agent: Agent; x: number; y: number; onClose: () => void }) {
  return (
    <ContextMenu x={x} y={y} onClose={onClose}>
      <button
        className="menu-row plain"
        disabled={!agent.read}
        title={agent.read ? undefined : "Only an agent whose finished turn was looked at"}
        onClick={() => (onClose(), herdrDo("agent.unread", { terminal: agent.address }))}
      >
        <MailBadge size={13} /><span className="flex1">Mark as unread</span>
      </button>
    </ContextMenu>
  );
}

const RANK: Record<Status, number> = { blocked: 4, done: 3, working: 2, idle: 1 };
const SECTIONS: { status: Status; label: string }[] = [
  { status: "blocked", label: "Needs you" },
  { status: "done", label: "Done" },
  { status: "working", label: "Working" },
  { status: "idle", label: "Idle" },
];

/** Agents by priority, the Herdr app's default sort: Needs you, Done, Working, Idle; newest first. */
function AgentsList({ world, sel }: { world: World; sel: Sel }) {
  const [folded, toggle] = useFolded<Status>();
  const [menu, setMenu] = useState<{ agent: Agent; x: number; y: number } | null>(null);
  const now = useNow();
  const sorted = [...world.agents].sort((a, b) => RANK[b.status] - RANK[a.status] || b.since - a.since);

  return (
    <section className="block agents">
      <div className="scroll">
        {world.connected && sorted.length === 0 && <div className="agents-empty">No agent status yet. Agents show up here when they report their status.</div>}
        {SECTIONS.map(({ status, label }) => {
          const members = sorted.filter((a) => a.status === status);
          if (!members.length) return null;
          return (
            <div key={status}>
              <div className="group" onClick={() => toggle(status)}>
                <span style={{ color: status === "idle" ? "var(--dim)" : `var(--${status})` }}>{label}</span>
                <span className="count">{members.length}</span>
              </div>
              {!folded.has(status) &&
                members.map((a) => (
                  <AgentRow
                    key={a.address}
                    a={a}
                    now={now}
                    focused={a.address === sel.pane}
                    onClick={() => sel.focusPane(a.space, a.tab, a.address)}
                    onMenu={(e) => (e.preventDefault(), setMenu({ agent: a, x: e.clientX, y: e.clientY }))}
                  />
                ))}
            </div>
          );
        })}
      </div>
      {menu && <AgentMenu {...menu} onClose={() => setMenu(null)} />}
    </section>
  );
}

function AgentRow({ a, now, focused, onClick, onMenu }: { a: Agent; now: number; focused: boolean; onClick: () => void; onMenu: (e: React.MouseEvent) => void }) {
  const idle = a.status === "idle" && !focused;
  return (
    <div className={`agent${focused ? " on" : ""}`} onClick={onClick} onContextMenu={onMenu}>
      <ProgramIcon program={a.program} />
      <div className="agent-label">
        <span className={`agent-name truncate${idle ? " idle" : ""}`}>{a.spaceName}</span>
        <span className="agent-detail truncate">· {a.detail}</span>
      </div>
      {a.machine && <span className="agent-machine">{a.machine}</span>}
      {a.since > 0 && <span className="agent-age">{duration(now - a.since)}</span>}
      <StatusMark status={a.status} />
    </div>
  );
}

/** Settings: alerts (sound, desktop notifications) and the theme (System follows the OS). */
function SettingsButton() {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useTheme();
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);
  const now = choice();
  const alerts = usePrefs();
  const [, bump] = useState(0);
  const notifyOn = alerts.notify && "Notification" in window && Notification.permission === "granted";
  const [hashing, setHashing] = useState(false);
  return (
    <div className="settings" ref={box}>
      {hashing && <PasswordHash onClose={() => setHashing(false)} />}
      <button className="footer-row" onClick={() => setOpen((o) => !o)}><Settings size={14} />Settings</button>
      {open && (
        <div className="menu">
          <div className="menu-title">Alerts</div>
          <button className="menu-row plain" onClick={() => setPrefs({ sound: !alerts.sound })}>
            <span className={`check${alerts.sound ? " on" : ""}`}>{alerts.sound && <Check size={11} />}</span>
            <span className="flex1">Sound</span>
            <span className="play" title="Play Done" onClick={(e) => (e.stopPropagation(), playSound("done"))}><Play size={11} />Done</span>
            <span className="play" title="Play Needs you" onClick={(e) => (e.stopPropagation(), playSound("blocked"))}><Play size={11} />Needs you</span>
          </button>
          <button
            className="menu-row plain"
            onClick={async () => {
              if (alerts.notify) {
                setPrefs({ notify: false });
                return disablePush();
              }
              if (pushSupported()) {
                const err = await enablePush();
                setPrefs({ notify: !err });
                if (err) toast(err);
                return;
              }
              const ok = await allowNotifications();
              setPrefs({ notify: ok });
              if (!ok) toast("Notifications are blocked for this site in the browser's settings.");
            }}
          >
            <span className={`check${notifyOn ? " on" : ""}`}>{notifyOn && <Check size={11} />}</span>
            <span className="flex1" title={pushSupported() ? `Also when no ${NAME} tab is open` : `Only while a ${NAME} tab is open (needs HTTPS for more)`}>Desktop notifications</span>
            {notifyOn && pushSupported() && (
              <span className="play" title="Send a test notification to this browser" onClick={async (e) => (e.stopPropagation(), toast((await testPush()) ?? "Test sent"))}><Play size={11} />Test</span>
            )}
          </button>
          {voiceAvailable() && (
            <>
              <div className="menu-title">Voice language</div>
              <div className="seg">
                {LANGS.map(([code, label]) => (
                  <button key={code} className={`seg-btn${voiceLang() === code ? " on" : ""}`} onClick={() => (setVoiceLang(code), bump((n) => n + 1))}>
                    {label}
                  </button>
                ))}
              </div>
            </>
          )}
          <div className="menu-title">Theme</div>
          {CHOICES.map((c) => {
            const t = THEMES.find((x) => x.name === c);
            return (
              <button key={c} className={`menu-row${c === now ? " on" : ""}`} onClick={() => setChoice(c)}>
                <span className="swatch" style={{ background: t ? t.colors.background : "linear-gradient(135deg, #17191d 50%, #ffffff 50%)", borderColor: t?.colors.accent }} />
                <span className="flex1">{c === "system" ? "System" : c}</span>
                {c === now && <Check size={13} />}
              </button>
            );
          })}
          <div className="menu-title">Account</div>
          <button className="menu-row plain" onClick={() => (setOpen(false), setHashing(true))}><KeyRound size={13} /><span className="flex1">Password hash</span></button>
          <button className="menu-row plain" onClick={signOut}><LogOut size={13} /><span className="flex1">Sign out</span></button>
        </div>
      )}
    </div>
  );
}

/** A new password's .env line (HERDR_WEB_PASSWORD_HASH): paste it into the server's .env and restart. */
function PasswordHash({ onClose }: { onClose: () => void }) {
  const [password, setPassword] = useState("");
  const [again, setAgain] = useState("");
  const [line, setLine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const make = async () => {
    if (!password || password !== again || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/hash", { method: "POST", body: JSON.stringify({ password }) });
      const j = await r.json();
      if (r.ok) setLine(j.line);
      else setError(j.error ?? `HTTP ${r.status}`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  const copy = async () => {
    if (!line || !(await copyText(line))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const enter = (e: React.KeyboardEvent) => e.key === "Enter" && make();
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="dialog">
        <div className="dialog-head">
          Password hash
          <button className="icon-btn" onClick={onClose}><X size={14} /></button>
        </div>
        <p className="dialog-note">Makes the <code>.env</code> line for a new password. Replace the <code>HERDR_WEB_PASSWORD_HASH</code> line in the server's <code>.env</code> with it and restart {NAME}. Every browser then signs in again.</p>
        <label className="field">
          <span>new password</span>
          <input autoFocus type="password" autoComplete="new-password" value={password} onChange={(e) => (setPassword(e.target.value), setLine(null))} onKeyDown={enter} />
        </label>
        <label className="field">
          <span>again</span>
          <input type="password" autoComplete="new-password" value={again} onChange={(e) => (setAgain(e.target.value), setLine(null))} onKeyDown={enter} />
        </label>
        {again && password !== again && <div className="dialog-error">The two passwords differ.</div>}
        {error && <div className="dialog-error">{error}</div>}
        {line && (
          <div className="ssh-key-box">
            <code className="ssh-key hash-line">{line}</code>
            <button className="btn" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
          </div>
        )}
        <div className="dialog-actions">
          <button className="btn" onClick={onClose}>Close</button>
          <button className="btn solid" onClick={make} disabled={busy || !password || password !== again}>{busy ? "Making…" : "Make hash"}</button>
        </div>
      </div>
    </div>
  );
}

/** Add a machine to herdr-core over ssh (what the Herdr app's Add machine does: `hc machine add`). */
function AddMachine() {
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hosts, setHosts] = useState<string[]>([]);
  const [key, setKey] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!open) return;
    setError(null);
    fetch("/api/ssh-hosts").then((r) => r.json()).then(setHosts, () => {});
    fetch("/api/ssh-key").then((r) => r.json()).then((j) => setKey(j.key ?? null), () => {});
  }, [open]);
  const copyKey = async () => {
    if (!key || !(await copyText(key))) return;
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  const add = async () => {
    if (!target.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/machine-add", { method: "POST", body: JSON.stringify({ target, name }) });
      const j = await r.json();
      if (r.ok) {
        setOpen(false);
        setTarget("");
        setName("");
      } else
        setError(
          j.asks
            ? `${j.error}. Add the key above to ~/.ssh/authorized_keys of that user on the machine, then Add again.`
            : j.error,
        );
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="footer-row dimmed" onClick={() => setOpen(true)}><Plus size={14} />Add machine</button>
      {open && (
        <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && !busy && setOpen(false)}>
          <div className="dialog">
            <div className="dialog-head">
              Add machine
              <button className="icon-btn" onClick={() => setOpen(false)} disabled={busy}><X size={14} /></button>
            </div>
            <p className="dialog-note">herdr-core reaches it over ssh and runs its terminals there. First add this server's key to <code>~/.ssh/authorized_keys</code> of that user on the machine. A new host key is accepted, and herdr-core is installed there if it is missing.</p>
            {key && (
              <div className="ssh-key-box">
                <code className="ssh-key">{key}</code>
                <button className="btn" onClick={copyKey}>{copied ? "Copied" : "Copy"}</button>
              </div>
            )}
            <label className="field">
              <span>ssh target</span>
              <input autoFocus list="ssh-hosts" placeholder="user@host or a Host from ~/.ssh/config" value={target} onChange={(e) => setTarget(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
              <datalist id="ssh-hosts">{hosts.map((h) => <option key={h} value={h} />)}</datalist>
            </label>
            <label className="field">
              <span>name (optional)</span>
              <input placeholder="defaults to the host" value={name} onChange={(e) => setName(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} />
            </label>
            {error && <div className="dialog-error">{error}</div>}
            <div className="dialog-actions">
              <button className="btn" onClick={() => setOpen(false)} disabled={busy}>Cancel</button>
              <button className="btn solid" onClick={add} disabled={busy || !target.trim()}>{busy ? "Adding…" : "Add"}</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
