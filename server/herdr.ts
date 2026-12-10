// Builds the world the UI draws from herdr-core: machines, spaces and tabs (each machine's
// `herdr-app` document, written by the Herdr app), terminals and agents (terminal.list).
// Live: events.subscribe triggers a refresh; a slow timer catches what events don't carry.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { HcConnection } from "./hc/connection.ts";
import type { Agent, LayoutNode, Machine, Pane, Program, Space, Status, Tab, World } from "../web/types.ts";

const SHARED_JSON = join(homedir(), ".config", "herdr-app", "shared.json");
/** herdr-web's own settings (this computer's display name, space colors, machine order). */
export const SETTINGS_JSON = join(homedir(), ".config", "herdr-web", "settings.json");

export type Settings = { localName?: string; spaceColors?: Record<string, string>; machineOrder?: string[]; spaceOrder?: string[] };

/** "This computer" (the herdr-core herdr-web runs beside) is hidden with HERDR_WEB_LOCAL=0: in Docker it is only the hub. */
const SHOW_LOCAL = process.env.HERDR_WEB_LOCAL !== "0";
const PALETTE = ["ansi4", "ansi3", "ansi6", "ansi5", "ansi2", "ansi1"];

export function writeSettings(s: Settings) {
  mkdirSync(dirname(SETTINGS_JSON), { recursive: true });
  writeFileSync(SETTINGS_JSON, JSON.stringify(s, null, 2) + "\n");
}

export function readSettings(): Settings {
  try {
    return JSON.parse(readFileSync(SETTINGS_JSON, "utf8"));
  } catch {
    return {};
  }
}
const REFRESH_MS = 5_000;
const GIT_TTL_MS = 30_000;

type Terminal = {
  address: string;
  cwd: string;
  title?: string | null;
  turn?: number;
  state: string;
  labels?: Record<string, string>;
  status?: { app?: string; state?: string } | null;
  status_ms?: number | null;
  foreground?: { name?: string; cwd?: string } | null;
};

type DocNode = { id: string; type: string; children?: DocNode[]; content?: { terminal?: string; mod?: string }; size?: { weight?: number } };
type DocSpace = { id: string; name: string; folder?: string; tabs: { id: string; name: string; root: DocNode }[] };

const RANK: Record<Status, number> = { blocked: 4, done: 3, working: 2, idle: 1 };

/** Known programs, by the app name hc reports or the foreground process name. */
const PROGRAMS: Record<string, Program> = {
  "claude-code": { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true },
  claude: { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true },
  codex: { key: "codex", name: "Codex", icon: "codex.svg", agent: true },
};
const SHELLS = new Set(["bash", "zsh", "sh", "fish", "nu", "dash"]);

function program(t: Terminal): Program | undefined {
  const app = t.status?.app;
  if (app && PROGRAMS[app]) return PROGRAMS[app];
  const fg = t.foreground?.name;
  if (fg && PROGRAMS[fg]) return PROGRAMS[fg];
  if (fg && SHELLS.has(fg)) return { key: fg, name: fg, icon: "shell.svg", tint: true };
  if (app) return { key: app, name: app, agent: true };
  return fg ? { key: fg, name: fg } : undefined;
}

/** The Herdr app's clean(): drop a leading status glyph from a title. */
const clean = (s?: string | null) => (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

/** An agent's live title, when it says more than the program's name (the Herdr app's rule). */
function telling(t: Terminal | undefined, prog?: Program): string | null {
  if (!t || !prog?.agent) return null;
  const live = clean(t.title);
  const path = /^[~/]/.test((t.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const ok = live && live !== t.address && live !== prog.name && !path && !live.includes("@") && live.toLowerCase() !== prog.key;
  return ok ? live : null;
}

function statusOf(t: Terminal): Status | undefined {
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

const prefix = (m: string | null, id: string) => (m ? `${m}/${id}` : id);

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

export class Herdr {
  private hc: HcConnection | null = null;
  private world: World = { machines: [], spaces: [], agents: [], panes: [], connected: false };
  private listeners = new Set<(w: World) => void>();
  private refreshing = false;
  private again = false;
  private timer: Timer | null = null;
  private git = new Map<string, { at: number; repo?: string; branch?: string }>();
  private homes = new Map<string, string>();
  private cpu = new Map<string, { idle: number; total: number }>();

  start() {
    this.connect();
    setInterval(() => this.refresh(), REFRESH_MS);
  }

  get current() {
    return this.world;
  }

  onChange(fn: (w: World) => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The live connection, for terminal streams and actions. */
  get connection() {
    return this.hc?.alive ? this.hc : null;
  }

  private connect() {
    const hc = new HcConnection();
    this.hc = hc;
    hc.closed.then((why) => {
      console.log(`hc: ${why}; reconnecting in 2s`);
      this.publish({ ...this.world, connected: false });
      setTimeout(() => this.connect(), 2000);
    });
    hc.ready
      .then(async () => {
        let partial = "";
        await hc.open("events.subscribe", {}, {
          onData: (bytes) => {
            partial += new TextDecoder().decode(bytes);
            if (partial.includes("\n")) {
              partial = partial.slice(partial.lastIndexOf("\n") + 1);
              this.soon();
            }
          },
          onClose: () => {},
        });
        await this.refresh();
      })
      .catch((e) => console.log(`hc: ${e.message}`));
  }

  /** Events come in bursts: one refresh per burst. */
  private soon() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, 120);
  }

  private async refresh() {
    const hc = this.connection;
    if (!hc) return;
    if (this.refreshing) {
      this.again = true;
      return;
    }
    this.refreshing = true;
    try {
      this.publish(await this.build(hc));
    } catch (e: any) {
      console.log(`refresh: ${e.message}`);
    } finally {
      this.refreshing = false;
      if (this.again) {
        this.again = false;
        this.soon();
      }
    }
  }

  private async build(hc: HcConnection): Promise<World> {
    const [list, machineList] = await Promise.all([
      hc.call<{ terminals: Terminal[] }>("terminal.list", {}),
      hc.call<{ machines: { name: string; state: string; temporary?: boolean }[] }>("machine.list", {}),
    ]);
    // Sidebar order: the one dragged in the sidebar (settings machineOrder), machines not in it after, by name.
    const order = readSettings().machineOrder ?? [];
    const rank = (n: string) => (order.includes(n) ? order.indexOf(n) : order.length);
    const remotes = machineList.machines.filter((m) => !m.temporary).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
    const machines: Machine[] = [
      ...(SHOW_LOCAL ? [{ name: null, label: readSettings().localName || undefined, connected: true }] : []),
      ...remotes.map((m) => ({ name: m.name, connected: m.state === "connected" })),
    ];

    const docs = await Promise.all(
      machines.map(async (m) => {
        if (!m.connected) return { m: m.name, spaces: [] as DocSpace[] };
        try {
          const d = await hc.call<{ value: { spaces?: DocSpace[] } | null }>("doc.get", { name: "herdr-app", ...(m.name ? { on: m.name } : {}) });
          return { m: m.name, spaces: d.value?.spaces ?? [] };
        } catch {
          return { m: m.name, spaces: [] as DocSpace[] };
        }
      }),
    );

    // space colors: herdr-web's own, else a Herdr app's on this computer (if any), else one picked from the id
    let colors: Record<string, string> = {};
    try {
      colors = JSON.parse(readFileSync(SHARED_JSON, "utf8"))["space.colors"] ?? {};
    } catch {}
    colors = { ...colors, ...(readSettings().spaceColors ?? {}) };

    const terms = new Map(list.terminals.map((t) => [t.address, t]));
    const spaces: Space[] = [];
    const agents: Agent[] = [];
    const panes: Pane[] = [];

    for (const { m, spaces: docSpaces } of docs) {
      const home = await this.home(hc, m);
      for (const ds of docSpaces) {
        const spaceId = prefix(m, ds.id);
        const first = ds.tabs.flatMap((t) => leaves(t.root)).map((a) => terms.get(prefix(m, a))).find(Boolean);
        const cwd = first?.foreground?.cwd ?? first?.cwd;
        const git = cwd ? await this.gitInfo(hc, m, cwd) : {};
        const autoName = git.repo ?? (cwd ? (cwd === home ? "~" : basename(cwd)) : "space");
        const spaceName = ds.name || autoName;
        const tabs: Tab[] = ds.tabs
          .filter((dt) => !isModOnlyTab(dt.root))
          .map((dt, i) => {
          const addrs = leaves(dt.root).map((a) => prefix(m, a));
          const ts = addrs.map((a) => terms.get(a)).filter((t): t is Terminal => !!t);
          const lead = ts.find((t) => program(t)?.agent) ?? ts[0];
          const prog = lead ? program(lead) : undefined;
          const named = !!dt.name;
          const base = named ? dt.name : prog?.name ?? "Terminal";
          const live = telling(lead, prog);
          const statuses = ts.map(statusOf).filter((s): s is Status => !!s);
          const status = statuses.sort((a, b) => RANK[b] - RANK[a])[0];
          for (const t of ts) {
            const p = program(t);
            panes.push({
              id: t.address,
              tab: prefix(m, dt.id),
              title: (p?.agent || SHELLS.has(p?.key ?? "")) && p ? p.name : clean(t.title) || p?.name || "shell",
              cwd: tilde(t.foreground?.cwd ?? t.cwd, home),
              path: t.foreground?.cwd ?? t.cwd,
              program: p,
              status: statusOf(t),
            });
            const st = statusOf(t);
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
        spaces.push({ id: spaceId, name: spaceName, machine: m, color: colors[spaceId] ?? PALETTE[[...spaceId].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PALETTE.length]!, git, tabs });
      }
    }
    // Sidebar order, across machines: the one dragged in the sidebar (settings spaceOrder); spaces not in it
    // follow, machine by machine, in each core's own order.
    const spaceOrder = readSettings().spaceOrder ?? [];
    const place = (id: string) => (spaceOrder.includes(id) ? spaceOrder.indexOf(id) : spaceOrder.length);
    const sorted = spaces.map((s, i) => ({ s, i })).sort((a, b) => place(a.s.id) - place(b.s.id) || a.i - b.i).map((x) => x.s);
    return { machines, spaces: sorted, agents, panes, connected: true };
  }

  /** A machine's home folder, to show paths as ~/... */
  private async home(hc: HcConnection, m: string | null): Promise<string> {
    if (!m) return homedir();
    const known = this.homes.get(m);
    if (known) return known;
    try {
      const r = await hc.call("machine.exec", { line: "printf %s \"$HOME\"", on: m, timeout: 10 });
      const h = atob(r.stdout);
      if (h) this.homes.set(m, h);
      return h || "";
    } catch {
      return "";
    }
  }

  /** Repo and branch of a folder on a machine, cached for 30 s. */
  private async gitInfo(hc: HcConnection, m: string | null, cwd: string): Promise<{ repo?: string; branch?: string }> {
    const key = `${m ?? ""}\0${cwd}`;
    const c = this.git.get(key);
    if (c && Date.now() - c.at < GIT_TTL_MS) return { repo: c.repo, branch: c.branch };
    let repo: string | undefined;
    let branch: string | undefined;
    try {
      const r = await hc.call("machine.exec", { argv: ["git", "-C", cwd, "rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], ...(m ? { on: m } : {}), timeout: 10 });
      if (r.code === 0) {
        const [top, br] = atob(r.stdout).trim().split("\n");
        repo = top ? basename(top) : undefined;
        branch = br === "HEAD" ? "detached" : br;
      }
    } catch {}
    this.git.set(key, { at: Date.now(), repo, branch });
    return { repo, branch };
  }

  /**
   * A machine's load: CPU (since the last call for that machine), memory without the file cache,
   * and the fullest local disk. Linux only (/proc). One machine.exec, no sleep: CPU is the delta
   * between two calls, so the first call reports none.
   */
  /** A new space gets the color its machine's spaces use least. */
  colorNewSpace(id: string) {
    const st = readSettings();
    const machine = id.includes("/") ? id.split("/")[0] : null;
    const used = this.world.spaces.filter((s) => s.machine === machine).map((s) => s.color);
    const color = [...PALETTE].sort((a, b) => used.filter((u) => u === a).length - used.filter((u) => u === b).length)[0]!;
    writeSettings({ ...st, spaceColors: { ...(st.spaceColors ?? {}), [id]: color } });
  }

  /** Re-reads everything now (after a settings change). */
  refreshNow() {
    this.soon();
  }

  async load(m: string | null): Promise<{ cpu?: number; mem?: number; disk?: number } | null> {
    const hc = this.connection;
    if (!hc) return null;
    const line =
      "head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; " +
      "df -P -l -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null | awk 'NR>1 && $1 ~ /^\\/dev\\//{sub(\"%\",\"\",$5); v=$5+0; if(v>d)d=v} END{print \"disk \" d+0}'";
    try {
      const r = await hc.call("machine.exec", { line, ...(m ? { on: m } : {}), timeout: 10 });
      if (r.code !== 0) return null;
      const out = atob(r.stdout);
      const cpuLine = out.match(/^cpu\s+(.*)$/m)?.[1]?.trim().split(/\s+/).map(Number) ?? [];
      const idle = (cpuLine[3] ?? 0) + (cpuLine[4] ?? 0);
      const total = cpuLine.reduce((a, b) => a + b, 0);
      const key = m ?? "";
      const prev = this.cpu.get(key);
      this.cpu.set(key, { idle, total });
      const cpu = prev && total > prev.total ? Math.round(100 * (1 - (idle - prev.idle) / (total - prev.total))) : undefined;
      const kb = (k: string) => Number(out.match(new RegExp(`^${k}:\\s+(\\d+)`, "m"))?.[1] ?? 0);
      const memTotal = kb("MemTotal");
      const mem = memTotal ? Math.round(100 * (1 - kb("MemAvailable") / memTotal)) : undefined;
      const disk = Number(out.match(/^disk (\d+)/m)?.[1] ?? NaN);
      return { cpu, mem, disk: Number.isFinite(disk) ? disk : undefined };
    } catch {
      return null;
    }
  }

  private publish(w: World) {
    this.world = w;
    for (const fn of this.listeners) fn(w);
  }
}

function tilde(p: string, home: string) {
  if (!home) return p;
  return p === home ? "~" : p.startsWith(home + "/") ? "~" + p.slice(home.length) : p;
}
