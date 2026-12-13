// Copied verbatim from herdr-app src/core/world-builder.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Builds the World the UI draws from herdr-core: machines, spaces and tabs (each machine's
// `herdr-app` document, written by the Herdr app or herdr-web), terminals and agents (terminal.list).
// Port of herdr-web server/herdr.ts. Live: events.subscribe triggers a refresh; a 5 s timer catches
// what events don't carry (git branch, a machine coming back).
//
// Differences from herdr-web (no settings file on the phone):
// - The hub's own core ("this computer", machine null) is shown only when its `herdr-app` document
//   has spaces. A hub is often just a container whose local machine runs nothing worth showing.
// - Machines are ordered by name; space colors are always picked from the space id (herdr-web's fallback).
import type { Agent, LayoutNode, Machine, Pane, Program, Space, Status, Tab, World } from "./world";
import { HcClient, JsonLines } from "./hc";
import { b64text } from "./bytes";

export const REFRESH_MS = 5_000;
const GIT_TTL_MS = 30_000;
export const PALETTE = ["ansi4", "ansi3", "ansi6", "ansi5", "ansi2", "ansi1"];

/** A terminal as terminal.list gives it (the fields we read). */
export type HcTerminal = {
  address: string;
  cwd: string;
  pid?: number | null;
  title?: string | null;
  turn?: number;
  state: string;
  labels?: Record<string, string>;
  status?: { app?: string; state?: string; kind?: string | null; msg?: string } | null;
  status_ms?: number | null;
  foreground?: { name?: string; cwd?: string; pid?: number; argv?: string[] } | null;
  /** the shared terminal's size now (set by its active viewer) */
  cols?: number;
  rows?: number;
};

export type DocNode = { id: string; type: string; children?: DocNode[]; content?: { terminal?: string; mod?: string }; size?: { weight?: number } };
export type DocSpace = { id: string; name: string; folder?: string; tabs: { id: string; name: string; root: DocNode }[] };

const RANK: Record<Status, number> = { blocked: 4, done: 3, working: 2, idle: 1 };

/** Known programs, by the app name hc reports or the foreground process name. */
const PROGRAMS: Record<string, Program> = {
  "claude-code": { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true },
  claude: { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true },
  codex: { key: "codex", name: "Codex", icon: "codex.svg", agent: true },
};
export const SHELLS = new Set(["bash", "zsh", "sh", "fish", "nu", "dash"]);

export function programOf(t: HcTerminal): Program | undefined {
  const app = t.status?.app;
  if (app && PROGRAMS[app]) return PROGRAMS[app];
  const fg = t.foreground?.name;
  if (fg && PROGRAMS[fg]) return PROGRAMS[fg];
  if (fg && SHELLS.has(fg)) return { key: fg, name: fg, icon: "shell.svg", tint: true };
  if (app) return { key: app, name: app, agent: true };
  return fg ? { key: fg, name: fg } : undefined;
}

/** Unicode property regexes, with a plain fallback for an engine without \\p{...} (older Hermes). */
function re(unicode: string, fallback: RegExp): RegExp {
  try {
    return new RegExp(unicode, "u");
  } catch {
    return fallback;
  }
}
// fallback: ASCII signs and the symbol / dingbat / braille / private-use blocks status glyphs come from
const LEAD_GLYPH = re("^[^\\p{L}\\p{N}\\p{Ps}\\p{Pi}]+", /^[\s!#-&*-/:-@\\\]^_`|}~\u00A0-\u00BF\u2000-\u2BFF\uE000-\uF8FF]+/);
const LEAD_TO_PATH = re("^[^\\p{L}\\p{N}~/]+", /^[\s!-.:-@[-`{|}\u00A0-\u00BF\u2000-\u2BFF\uE000-\uF8FF]+/);

/** The Herdr app's clean(): drop a leading status glyph from a title. */
const clean = (s?: string | null) =>
  (s ?? "")
    .replace(LEAD_GLYPH, "")
    .replace(/^\[ [!.] \] /, "")
    .trim();

/** An agent's live title, when it says more than the program's name (the Herdr app's rule). */
function telling(t: HcTerminal | undefined, prog?: Program): string | null {
  if (!t || !prog?.agent) return null;
  const live = clean(t.title);
  const path = /^[~/]/.test((t.title ?? "").replace(LEAD_TO_PATH, ""));
  const ok = live && live !== t.address && live !== prog.name && !path && !live.includes("@") && live.toLowerCase() !== prog.key;
  return ok ? live : null;
}

export function statusOf(t: HcTerminal): Status | undefined {
  const s = t.status?.state;
  if (s === "working" || s === "blocked" || s === "idle") return s;
  if (s === "error") return "blocked";
  // "done" = finished while nobody looked; the Herdr app marks a look with herdr.seen = turn
  if (s === "done") return t.labels?.["herdr.seen"] === String(t.turn) ? "idle" : "done";
  return undefined;
}

function leaves(n: DocNode, out: string[] = []): string[] {
  if (n.content?.terminal) out.push(n.content.terminal);
  for (const c of n.children ?? []) leaves(c, out);
  return out;
}

function hasMod(n: DocNode): boolean {
  if (n.content?.mod) return true;
  return (n.children ?? []).some(hasMod);
}

/** True for desktop mod-only tabs (e.g. open file tabs): zero terminals, at least one mod pane. */
export function isModOnlyTab(root: DocNode): boolean {
  return leaves(root).length === 0 && hasMod(root);
}

export const prefix = (m: string | null, id: string) => (m ? `${m}/${id}` : id);
/** `server-1/t4` -> "server-1"; `t4` -> null */
export const machineOf = (address: string) => (address.includes("/") ? address.slice(0, address.indexOf("/")) : null);
const on = (m: string | null) => (m ? { on: m } : {});
const basename = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;

/** Layout ids and terminal addresses as this core knows them (`server-1/t4`), omitting desktop mod panes. */
export function qualify(n: DocNode, m: string | null): LayoutNode {
  if (n.children?.length) {
    const kept = n.children.filter((c) => leaves(c).length > 0 || !hasMod(c)).map((c) => qualify(c, m));
    if (kept.length === 1) return { ...kept[0]!, weight: n.size?.weight ?? kept[0]!.weight };
    return { id: prefix(m, n.id), type: n.type, weight: n.size?.weight ?? 1, children: kept };
  }
  return {
    id: prefix(m, n.id),
    type: n.type,
    weight: n.size?.weight ?? 1,
    terminal: n.content?.terminal ? prefix(m, n.content.terminal) : undefined,
  };
}

/** herdr-web's color fallback: one palette entry picked from the space id. */
export function spaceColor(spaceId: string): string {
  return PALETTE[[...spaceId].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length]!;
}

function tilde(p: string, home: string) {
  if (!home) return p;
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}

export const EMPTY_WORLD: World = { machines: [], spaces: [], agents: [], panes: [], connected: false };

export class WorldBuilder {
  private world: World = EMPTY_WORLD;
  private terms = new Map<string, HcTerminal>();
  private refreshing = false;
  private again = false;
  private soonTimer: ReturnType<typeof setTimeout> | null = null;
  private tick: ReturnType<typeof setInterval> | null = null;
  private git = new Map<string, { at: number; repo?: string; branch?: string }>();
  private homes = new Map<string, string>();
  private stopped = false;
  private hc: HcClient | null = null;

  /** the last published world, serialized: an unchanged world is not published again (item 11) */
  private lastJson = "";
  /** ms epoch of the last events.subscribe bytes (heartbeats every 15 s): the session's watchdog */
  lastEventAt = 0;
  /** a fact of this terminal changed on the hub (status, turn, title...): its chat reads now */
  onTerminalEvent?: (address: string, type: string) => void;

  /**
   * onWorld: the world changed (UI). onRefresh: after every refresh, changed or not (feeds look at
   * their terminal's raw facts, which the world does not carry).
   */
  constructor(
    private onWorld: (w: World) => void,
    private onRefresh?: (w: World) => void,
  ) {}

  /** A world saved on the phone, shown (marked not connected) until the first refresh (item 7). */
  seed(w: World) {
    if (this.world.spaces.length || this.world.machines.length) return;
    this.world = { ...w, connected: false };
  }

  get current() {
    return this.world;
  }

  /** The raw terminal.list entry of an address, from the last refresh. */
  terminal(address: string): HcTerminal | undefined {
    return this.terms.get(address);
  }

  /** A machine's home folder (cached), to show paths as ~/... */
  async home(hc: HcClient, m: string | null): Promise<string> {
    const key = m ?? "";
    const known = this.homes.get(key);
    if (known) return known;
    try {
      const r = await hc.call("machine.exec", { line: 'printf %s "$HOME"', ...on(m), timeout: 10 });
      const h = b64text(r.stdout);
      if (h) this.homes.set(key, h);
      return h;
    } catch {
      return "";
    }
  }

  /** Start on a fresh connection (first connect and every reconnect). */
  async attach(hc: HcClient) {
    this.hc = hc;
    this.lastEventAt = Date.now();
    this.homes.clear();
    if (!this.tick) this.tick = setInterval(() => this.refresh(), REFRESH_MS);
    const lines = new JsonLines();
    try {
      await hc.open("events.subscribe", {}, {
        onData: (bytes) => {
          this.lastEventAt = Date.now();
          // any fact change (heartbeats aside) means the world may have changed: one refresh per burst
          let any = false;
          for (const e of lines.push(bytes)) {
            if (isHeartbeat(e)) continue;
            any = true;
            const a = e?.params?.terminal;
            if (typeof a === "string") this.onTerminalEvent?.(a, String(e.params.type ?? ""));
          }
          if (any) this.soon();
        },
        onClose: () => {},
      });
    } catch {}
    await this.refresh();
  }

  /** The connection was lost: keep the last world, marked not connected. */
  detach() {
    this.hc = null;
    this.publish({ ...this.world, connected: false });
  }

  stop() {
    this.stopped = true;
    this.hc = null;
    if (this.tick) clearInterval(this.tick);
    if (this.soonTimer) clearTimeout(this.soonTimer);
    this.tick = null;
    this.soonTimer = null;
  }

  /** Events come in bursts: one refresh per burst. */
  soon() {
    if (this.soonTimer || this.stopped) return;
    this.soonTimer = setTimeout(() => {
      this.soonTimer = null;
      this.refresh();
    }, 120);
  }

  /** A refresh that starts now (waits for one already running first): pull to refresh. */
  async refreshNow() {
    for (let i = 0; i < 200 && this.refreshing; i++) await new Promise((r) => setTimeout(r, 50));
    await this.refresh();
  }

  async refresh() {
    const hc = this.hc;
    if (!hc?.alive || this.stopped) return;
    if (this.refreshing) {
      this.again = true;
      return;
    }
    this.refreshing = true;
    try {
      // first the world with the git info known so far, at once; then the missing git info, in parallel
      const data = await this.fetch(hc);
      if (this.hc !== hc || this.stopped) return;
      const w = this.compose(data);
      this.publish(w);
      this.onRefresh?.(w);
      const missing = data.gitKeys.filter((k) => !this.gitFresh(k));
      if (missing.length) {
        const changed = await Promise.all(missing.map((k) => this.gitInfo(hc, k)));
        if (changed.some(Boolean) && this.hc === hc && !this.stopped) this.publish(this.compose(data));
      }
    } catch {
      // a failed refresh keeps the last world; the next tick tries again
    } finally {
      this.refreshing = false;
      if (this.again) {
        this.again = false;
        this.soon();
      }
    }
  }

  /** Everything a world is made of, from hc: terminals, machines, each machine's layout and home. */
  private async fetch(hc: HcClient) {
    const [list, machineList] = await Promise.all([
      hc.call<{ terminals: HcTerminal[] }>("terminal.list", {}),
      hc.call<{ machines: { name: string; state: string; temporary?: boolean }[] }>("machine.list", {}),
    ]);
    const remotes = machineList.machines.filter((m) => !m.temporary).sort((a, b) => a.name.localeCompare(b.name));
    const all: Machine[] = [{ name: null, connected: true }, ...remotes.map((m) => ({ name: m.name, connected: m.state === "connected" }))];
    const docs = await Promise.all(
      all.map(async (m) => {
        if (!m.connected) return { m: m.name, spaces: [] as DocSpace[] };
        try {
          const d = await hc.call<{ value: { spaces?: DocSpace[] } | null }>("doc.get", { name: "herdr-app", ...on(m.name) });
          return { m: m.name, spaces: Array.isArray(d.value?.spaces) ? d.value!.spaces! : [] };
        } catch {
          return { m: m.name, spaces: [] as DocSpace[] };
        }
      }),
    );
    // the hub's own core: only when it has spaces of its own
    const showLocal = docs[0]!.spaces.length > 0;
    const used = (showLocal ? docs : docs.slice(1)).filter((d) => d.spaces.length);
    // homes of every machine with spaces, in parallel (cached after the first time)
    const homes = new Map<string | null, string>(await Promise.all(used.map(async (d) => [d.m, await this.home(hc, d.m)] as const)));
    const terms = new Map(list.terminals.map((t) => [t.address, t]));
    const gitKeys: string[] = [];
    for (const { m, spaces } of used)
      for (const ds of spaces) {
        const cwd = firstCwd(ds, m, terms);
        if (cwd) gitKeys.push(gitKey(m, cwd));
      }
    return { all, showLocal, used, homes, terms, gitKeys };
  }

  /** The world from fetched data and the git info cached now. */
  private compose(data: Awaited<ReturnType<WorldBuilder["fetch"]>>): World {
    const { all, showLocal, used, homes, terms } = data;
    const machines = showLocal ? all : all.slice(1);
    this.terms = terms;
    const spaces: Space[] = [];
    const agents: Agent[] = [];
    const panes: Pane[] = [];

    for (const { m, spaces: docSpaces } of used) {
      const home = homes.get(m) ?? "";
      for (const ds of docSpaces) {
        const spaceId = prefix(m, ds.id);
        const cwd = firstCwd(ds, m, terms);
        const c = cwd ? this.git.get(gitKey(m, cwd)) : undefined;
        const git = c ? { ...(c.repo ? { repo: c.repo } : {}), ...(c.branch ? { branch: c.branch } : {}) } : {};
        const autoName = git.repo ?? (cwd ? (cwd === home ? "~" : basename(cwd)) : "space");
        const spaceName = ds.name || autoName;
        const tabs: Tab[] = (ds.tabs ?? [])
          .filter((dt) => !isModOnlyTab(dt.root))
          .map((dt, i) => {
          const addrs = leaves(dt.root).map((a) => prefix(m, a));
          const ts = addrs.map((a) => terms.get(a)).filter((t): t is HcTerminal => !!t);
          const lead = ts.find((t) => programOf(t)?.agent) ?? ts[0];
          const prog = lead ? programOf(lead) : undefined;
          const named = !!dt.name;
          const base = named ? dt.name : (prog?.name ?? "Terminal");
          const live = telling(lead, prog);
          const statuses = ts.map(statusOf).filter((s): s is Status => !!s);
          const status = statuses.sort((a, b) => RANK[b] - RANK[a])[0];
          for (const t of ts) {
            const p = programOf(t);
            const st = statusOf(t);
            const pane: Pane & { size?: { cols: number; rows: number } } = {
              id: t.address,
              tab: prefix(m, dt.id),
              title: (p?.agent || SHELLS.has(p?.key ?? "")) && p ? p.name : clean(t.title) || p?.name || "shell",
              cwd: tilde(t.foreground?.cwd ?? t.cwd, home),
              path: t.foreground?.cwd ?? t.cwd,
              program: p,
              status: st,
              // the shared terminal's size now (not in the contract yet: Pane.size?: { cols; rows })
              ...(t.cols && t.rows ? { size: { cols: t.cols, rows: t.rows } } : {}),
            };
            panes.push(pane);
            if (st && p?.agent) {
              agents.push({
                address: t.address,
                machine: m,
                space: spaceId,
                spaceName,
                tab: prefix(m, dt.id),
                // the agents list reads "space · detail": a named tab or the agent's own title, else the tab's place
                detail: (named ? dt.name : null) ?? telling(t, p) ?? String(i + 1),
                program: p,
                status: st,
                since: t.status_ms ?? 0,
                // finished a turn and was looked at: "Mark as unread" clears herdr.seen and it is Done again
                read: t.status?.state === "done" && st === "idle",
              });
            }
          }
          return {
            id: prefix(m, dt.id),
            name: (dt.name === prog?.name || !named) && live ? live : base,
            status,
            program: prog,
            root: qualify(dt.root, m),
          };
        });
        spaces.push({ id: spaceId, name: spaceName, machine: m, color: spaceColor(spaceId), git, tabs });
      }
    }
    return { machines, spaces, agents, panes, connected: true };
  }

  private gitFresh(key: string) {
    const c = this.git.get(key);
    return !!c && Date.now() - c.at < GIT_TTL_MS;
  }

  /** Repo and branch of a folder on a machine (cached 30 s). True when it differs from what was cached. */
  private async gitInfo(hc: HcClient, key: string): Promise<boolean> {
    const [mk, cwd] = key.split("\0") as [string, string];
    const m = mk || null;
    let repo: string | undefined;
    let branch: string | undefined;
    try {
      const r = await hc.call("machine.exec", { argv: ["git", "-C", cwd, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], ...on(m), timeout: 10 });
      if (r.code === 0) {
        const [top, br] = b64text(r.stdout).trim().split("\n");
        repo = top ? basename(top) : undefined;
        branch = br === "HEAD" ? "detached" : br;
      }
    } catch {
      return false;
    }
    const old = this.git.get(key);
    this.git.set(key, { at: Date.now(), repo, branch });
    return old?.repo !== repo || old?.branch !== branch;
  }

  private publish(w: World) {
    const json = JSON.stringify(w);
    if (json === this.lastJson) return;
    this.lastJson = json;
    this.world = w;
    this.onWorld(w);
  }
}

const gitKey = (m: string | null, cwd: string) => `${m ?? ""}\0${cwd}`;

/** The folder of a space's first terminal (its git repo names the space). */
function firstCwd(ds: DocSpace, m: string | null, terms: Map<string, HcTerminal>): string | undefined {
  const first = (ds.tabs ?? [])
    .flatMap((t) => leaves(t.root))
    .map((a) => terms.get(prefix(m, a)))
    .find(Boolean);
  return first?.foreground?.cwd ?? first?.cwd;
}

export function isHeartbeat(e: any): boolean {
  return e?.method === "heartbeat" || e?.type === "heartbeat" || e?.kind === "heartbeat" || e?.params?.type === "heartbeat" || e?.event === "heartbeat";
}
