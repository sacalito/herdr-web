// Copied verbatim from herdr-app src/core/session.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// One host: connection, reconnects, the live World, and every HerdrSession call.
//
// Error convention with the native SSH module (modules/sacherd-ssh), for `Connect` and the
// transport's onClose reason:
//   "auth: <why>"    the host refused the key (or passphrase): never retried, state "failed"
//   "hostkey: <why>" the host key is not the one saved in the profile: never retried, state "failed"
//   anything else    network / remote command trouble: reconnect with backoff (state "reconnecting")
// A close before herdr-core answered hello counts the same way. The session also refuses a
// ConnectResult whose hostKey differs from profile.hostKey ("hostkey: changed").
import type {
  ChatFeed,
  ChatMessage,
  Connect,
  FileEntry,
  HerdrSession,
  LayoutCommand,
  MachineLoad,
  PastSession,
  Profile,
  ProfileSecrets,
  SearchHit,
  SessionSnapshot,
  SessionState,
  SlashCommand,
  TermStream,
  World,
} from "./contract";
import { HcClient, HcError, SUBMIT, unsent, type Channel } from "./hc";
import { WorldBuilder, EMPTY_WORLD, machineOf, programOf, type HcTerminal } from "./world-builder";
import { runLayout } from "./layout";
import { AgentChat, Limiter, type ChatStore } from "./chat";
import { b64text, base64Encode, utf8Encode } from "./bytes";
import { Box } from "./box";
import { FOLDED, boxEdit, sameInput } from "./input";
import { LIST_SESSIONS, MAX_SESSIONS, isSessionId, parseSessions } from "./sessions";
import * as files from "./files";
import { listCommands, mergeHits, registerPushDoc, searchMachine, searchMessages, startAgent, unregisterPushDoc, type Program } from "./extras";

/** Waits between reconnect attempts, in ms (the last one repeats). */
export const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** terminal.put takes at most 8 MB */
const PUT_MAX = 8 * 1024 * 1024;
/** SSH + `hc connect` + hello, all of it, at most this long (item 20, JS side) */
export const DIAL_TIMEOUT_MS = 20_000;
/** a liveness check (wake, a timed-out call, silent events) waits this long for hc */
const PING_MS = 3_000;
/** bytes received this recently = the link is alive, no ping before a message */
const FRESH_MS = 2_000;
/** events.subscribe sends a heartbeat every 15 s: this much silence makes the link suspect */
const EVENTS_SILENT_MS = 40_000;
const WATCHDOG_MS = 10_000;
/** messages per agent kept in a snapshot (item 7) */
const SNAPSHOT_MESSAGES = 30;

export const isFatal = (reason: string) => /^(auth|hostkey):/i.test(reason.trim());

export type SessionExtras = {
  /** SHA256:... host key of the current connection (save it in the profile on first connect) */
  readonly hostKey: string | null;
};

export type SessionOptions = {
  /** what the last session saved (snapshot()): its world and chats are shown at once, marked not connected */
  snapshot?: SessionSnapshot | null;
  /** each conversation's copy on the phone: chats open from it and only read what is new */
  chatStore?: ChatStore;
  /** tests only: a connect hanging longer than this is given up (default DIAL_TIMEOUT_MS) */
  dialTimeoutMs?: number;
};

export function createSession(profile: Profile, secrets: ProfileSecrets, connect: Connect, opts: SessionOptions = {}): HerdrSession & SessionExtras {
  return new Session(profile, secrets, connect, opts);
}

class Session implements HerdrSession, SessionExtras {
  state: SessionState = { kind: "connecting" };
  hostKey: string | null = null;
  coreId: string | null = null;
  private dialTimeoutMs: number;
  private hc: HcClient | null = null;
  private builder: WorldBuilder;
  private listeners = new Set<() => void>();
  /** one shared chat per agent address, preloaded in the background */
  private feeds = new Map<string, AgentChat>();
  /** every feed's hc calls, at most 3 at a time */
  readonly limiter = new Limiter(3);
  private attempt = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private ended = false;
  /** a dial (connect + hello) is running; its number, so a dial given up on is ignored when it lands */
  private dialing = 0;
  private dialNo = 0;
  private checking = false;
  private watchdog: ReturnType<typeof setInterval>;
  /** chats saved on the phone, used once when a feed is made */
  private seeds = new Map<string, ChatMessage[]>();
  private chatStore?: ChatStore;
  /** agents whose feed is still to be made (one per turn of the event loop: each reads its copy from the phone) */
  private preload: string[] = [];
  private preloading = false;

  constructor(
    private profile: Profile,
    private secrets: ProfileSecrets,
    private connectFn: Connect,
    opts: SessionOptions = {},
  ) {
    this.builder = new WorldBuilder(
      () => this.emit(),
      (w) => {
        if (w.connected) this.syncFeeds(w);
      },
    );
    this.chatStore = opts.chatStore;
    this.dialTimeoutMs = opts.dialTimeoutMs ?? DIAL_TIMEOUT_MS;
    // a hub event names its terminal: that agent's chat reads now
    this.builder.onTerminalEvent = (address) => this.feeds.get(address)?.stir();
    if (opts.snapshot) {
      this.builder.seed(opts.snapshot.world);
      for (const [a, msgs] of Object.entries(opts.snapshot.chats ?? {})) if (msgs?.length) this.seeds.set(a, msgs);
    }
    // silent events (heartbeats every 15 s) = the link may be dead
    this.watchdog = setInterval(() => {
      if (this.state.kind === "connected" && this.hc?.alive && Date.now() - this.builder.lastEventAt > EVENTS_SILENT_MS) this.checkLink("events silent");
    }, WATCHDOG_MS);
    this.dial();
  }

  turnOf(address: string): number | undefined {
    return this.builder.terminal(address)?.turn;
  }

  get world(): World {
    return this.builder.current ?? EMPTY_WORLD;
  }

  subscribe(cb: () => void) {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /** Pull to refresh (item 14): the world now; a reconnect only when not connected. */
  async refresh(): Promise<void> {
    if (this.state.kind === "connected" && this.hc?.alive) {
      await this.builder.refreshNow();
      for (const f of this.feeds.values()) f.poke();
    } else this.wake();
  }

  /** The app came to the foreground (item 2): a live link answers within 3 s, else redial at once. */
  wake(): void {
    if (this.ended || this.state.kind === "failed") return;
    if (this.state.kind === "connected" && this.hc?.alive) this.checkLink("wake");
    else this.redialNow("woke up");
  }

  /** Is the link alive? One cheap call; no answer in 3 s = redial now. */
  private checkLink(why: string) {
    const hc = this.hc;
    if (!hc?.alive || this.checking) return;
    this.checking = true;
    hc.ping(PING_MS).then((ok) => {
      this.checking = false;
      if (this.hc !== hc || this.ended) return;
      if (ok) {
        this.builder.lastEventAt = Date.now();
        this.builder.soon();
      } else this.redialNow(`no answer (${why})`);
    });
  }

  /** Drop the current link (if any) and dial at once, backoff reset. */
  private redialNow(reason: string) {
    if (this.ended) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.attempt = 0;
    const hc = this.hc;
    if (hc) {
      this.hc = null;
      this.builder.detach();
      hc.close();
    }
    this.lastReason = reason;
    if (this.dialing) return; // a dial is on its way
    this.dial();
  }

  private emit() {
    for (const cb of this.listeners) cb();
  }

  private setState(s: SessionState) {
    this.state = s;
    this.emit();
  }

  private async dial() {
    if (this.ended) return;
    const no = ++this.dialNo;
    this.dialing = no;
    if (this.attempt > 0) this.setState({ kind: "reconnecting", reason: this.lastReason, attempt: this.attempt });
    else this.setState({ kind: "connecting" });
    // SSH, the remote command and herdr-core's hello: 20 s in all (item 20)
    let gaveUp = false;
    const timer = setTimeout(() => {
      gaveUp = true;
      if (this.dialing === no) this.dialing = 0;
      const hc = this.hc;
      if (hc && !hc.alive) return;
      if (this.state.kind !== "connected" && this.dialNo === no) {
        if (hc) {
          this.hc = null;
          hc.close();
        }
        this.lost("connect timed out");
      }
    }, this.dialTimeoutMs);
    let hc: HcClient;
    try {
      const r = await this.connectFn(this.profile, this.secrets);
      if (this.ended || gaveUp || this.dialNo !== no) {
        r.transport.close();
        return;
      }
      if (this.profile.hostKey && r.hostKey && r.hostKey !== this.profile.hostKey) {
        clearTimeout(timer);
        this.dialing = 0;
        r.transport.close();
        return this.lost(`hostkey: changed (saved ${this.profile.hostKey}, got ${r.hostKey})`);
      }
      this.hostKey = r.hostKey;
      hc = new HcClient(r.transport);
    } catch (e: any) {
      clearTimeout(timer);
      if (this.dialing === no) this.dialing = 0;
      if (gaveUp || this.dialNo !== no) return;
      return this.lost(String(e?.message ?? e));
    }
    this.hc = hc;
    // a call that times out: maybe a dead link, check it
    hc.onSuspect = () => this.checkLink("a call timed out");
    hc.closed.then((why) => {
      if (this.hc !== hc) return;
      this.hc = null;
      this.builder.detach();
      this.lost(why);
    });
    try {
      const hello = await hc.ready;
      clearTimeout(timer);
      if (this.dialing === no) this.dialing = 0;
      if (this.ended || this.hc !== hc) return;
      this.attempt = 0;
      this.coreId = hello.core?.id || null;
      this.setState({ kind: "connected", version: hello.version });
      await this.builder.attach(hc);
    } catch {
      // closed before hello: hc.closed handles it
      clearTimeout(timer);
      if (this.dialing === no) this.dialing = 0;
    }
  }

  private lastReason = "";

  private lost(reason: string) {
    if (this.ended) return;
    this.lastReason = reason;
    if (isFatal(reason)) {
      this.setState({ kind: "failed", reason });
      return;
    }
    this.attempt++;
    this.setState({ kind: "reconnecting", reason, attempt: this.attempt });
    const wait = BACKOFF_MS[Math.min(this.attempt - 1, BACKOFF_MS.length - 1)]!;
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(() => {
      this.retry = null;
      this.dial();
    }, wait);
  }

  private need(): HcClient {
    const hc = this.hc;
    if (!hc?.alive || this.state.kind !== "connected") throw new HcError("closed", "not connected to herdr-core");
    return hc;
  }

  async do(cmd: LayoutCommand): Promise<void> {
    await runLayout(this.need(), cmd, this.world);
    this.builder.soon();
  }

  /** The shared feed of an address (made when missing). close() on what this returns only drops its own subscriptions. */
  chat(address: string): ChatFeed {
    return new FeedView(this.feed(address), () => this.live());
  }

  private feed(address: string): AgentChat {
    let f = this.feeds.get(address);
    if (!f || f.disposed) {
      const seed = this.seeds.get(address);
      this.seeds.delete(address);
      f = new AgentChat(
        address,
        {
          hc: () => (this.hc?.alive ? this.hc : null),
          terminal: (a) => this.builder.terminal(a),
          limiter: this.limiter,
          store: this.chatStore,
        },
        seed,
      );
      this.feeds.set(address, f);
    }
    return f;
  }

  /**
   * After every world refresh: a feed for every agent (new ones preloaded, blocked / working /
   * newest first: the limiter runs them in that order), feeds of gone terminals disposed, and
   * every feed told, so the ones whose terminal changed read soon.
   */
  private syncFeeds(w: World) {
    for (const [a, f] of this.feeds)
      if (!this.builder.terminal(a)) {
        f.close();
        this.feeds.delete(a);
      }
    const rank = { blocked: 0, working: 1, done: 2, idle: 3 } as const;
    const agents = [...w.agents].sort((x, y) => rank[x.status] - rank[y.status] || y.since - x.since);
    this.preload = agents.filter((a) => (a.program.key === "claude" || a.program.key === "codex") && !this.feeds.has(a.address)).map((a) => a.address);
    this.preloadNext();
    for (const f of this.feeds.values()) f.onWorld();
  }

  /** Makes the missing feeds one at a time, so reading their copies never holds the screen. */
  private preloadNext() {
    if (this.preloading || !this.preload.length) return;
    this.preloading = true;
    setTimeout(() => {
      this.preloading = false;
      if (this.ended) return;
      const a = this.preload.shift();
      if (a && this.builder.terminal(a)) this.feed(a).onWorld();
      this.preloadNext();
    }, 0);
  }

  /** The link, proven alive before anything is typed: bytes just came, or it answers a ping now. Else redial at once. */
  private async live(): Promise<HcClient> {
    const hc = this.need();
    if (Date.now() - hc.lastRx < FRESH_MS || (await hc.ping(PING_MS))) return hc;
    if (this.hc === hc) this.redialNow("no answer before a message");
    throw new HcError("unsent", "not connected to herdr-core");
  }

  /** The agent's box read now over the link as it is now (box.ts), for as long as `fn` runs; null = not Claude Code. */
  private async withBox<T>(address: string, fn: (box: Box | null, hc: HcClient) => Promise<T>): Promise<T> {
    const hc = await this.live();
    // not listed yet (just connected): asked for; hc refuses when it is gone
    const t = this.builder.terminal(address) ?? (await hc.call<HcTerminal>("terminal.get", { terminal: address }));
    if (programOf(t)?.key !== "claude") return fn(null, hc);
    const box = await Box.open(hc, address, t);
    try {
      return await fn(box, hc);
    } finally {
      box.close();
    }
  }

  /** What goes into one terminal's box goes one after the other: a draft's keys never land in a message (per address). */
  private turns = new Map<string, Promise<unknown>>();

  private inTurn<T>(address: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.turns.get(address) ?? Promise.resolve()).then(fn, fn);
    this.turns.set(address, next);
    const done = () => {
      if (this.turns.get(address) === next) this.turns.delete(address);
    };
    next.then(done, done);
    return next;
  }

  private taken = new Map<string, number>();

  boxTaken(address: string): number {
    return this.taken.get(address) ?? 0;
  }

  /** Empties the box for a message or a key of ours; said first, so the emptied box is not read as "the person cleared it". */
  private takeBox(address: string, box: Box): Promise<void> {
    this.taken.set(address, this.boxTaken(address) + 1);
    return box.empty();
  }

  send(address: string, text: string): Promise<boolean> {
    // a slash command (/clear, /new, /resume, /compact...) may switch the agent to another session file:
    // its feed reads every 500 ms until it did (or 10 s)
    const slash = text.trimStart().startsWith("/");
    if (slash) this.feeds.get(address)?.expectSwitch();
    return this.inTurn(address, async () => {
      // the link the box was read on: a newer one knows nothing of that box
      const { typed, hc } = await unsent(this.withBox(address, async (box, link) => ({ typed: await this.makeRoom(address, box, text, slash), hc: link })));
      if (!hc.alive) throw new HcError("unsent", "not connected to herdr-core");
      const back = slash || typed ? undefined : this.back.get(address);
      this.back.delete(address);
      if (back) text = `${back}\n\n${text}`;
      try {
        if (typed) await hc.call("terminal.keys", { terminal: address, keys: ["enter"] }, { ...SUBMIT, timeoutMs: 30_000 });
        else await hc.call("terminal.send", { terminal: address, text }, SUBMIT);
      } catch (e) {
        // it may have arrived: the transcript then has both as one
        throw back && e instanceof Error ? Object.assign(e, { joined: true }) : e;
      }
      if (slash) this.lastSent.delete(address);
      else if (!typed) this.lastSent.set(address, text);
      if (slash) this.feeds.get(address)?.expectSwitch();
      this.feeds.get(address)?.stir();
      this.builder.soon();
      return !!back;
    });
  }

  /**
   * Before a message: true = the box already holds exactly this text (the chat's draft, input-sync), Enter is enough;
   * else the box is seen empty when this resolves, since hc types after what is left in it.
   */
  private async makeRoom(address: string, box: Box | null, text: string, slash: boolean): Promise<boolean> {
    if (!box) return false;
    const held = await box.read();
    if (held === null) throw new HcError("box", "the agent's input box is not on its screen");
    const stopped = this.stopped.get(address);
    this.stopped.delete(address);
    if (held && held === text.trimEnd()) return true;
    // a stopped message that had no answer yet: Claude Code takes it back out of the session and puts it in the box,
    // as Esc does in the terminal. Plain text comes back into the chat's draft (input-sync); one with an image or a
    // folded paste cannot, so it goes again in front of this one instead of being cleared away
    // (2026-12-18: a stopped "[Image #8] remove icon" was lost when the next message was sent)
    if (stopped && !slash && FOLDED.test(held)) this.back.set(address, stopped);
    if (held.trim()) await this.takeBox(address, box);
    return false;
  }

  sendQueued(address: string): Promise<void> {
    return this.inTurn(address, async () => {
      await this.withBox(address, async (box, hc) => {
        if (box) await this.takeBox(address, box);
        await hc.call("terminal.keys", { terminal: address, keys: ["ctrl+enter"] }, { ...SUBMIT, timeoutMs: 30_000 });
      });
      this.feeds.get(address)?.stir();
      this.builder.soon();
    });
  }

  look(address: string): Promise<{ text: string; box?: string | null }> {
    return this.withBox(address, async (box) => (box ? { box: await box.read(), text: box.text } : { text: "" }));
  }

  async sessions(address: string): Promise<PastSession[]> {
    const hc = this.need();
    const feed = this.feed(address);
    for (let i = 0; i < 100 && feed.loading && !feed.disposed; i++) await new Promise((r) => setTimeout(r, 100));
    const file = feed.claudeFile;
    if (!file) return [];
    const dir = file.slice(0, file.lastIndexOf("/"));
    const current = file.slice(dir.length + 1).replace(/\.jsonl$/, "");
    const m = address.includes("/") ? address.slice(0, address.indexOf("/")) : null;
    const r = await hc.call<{ code: number | null; stdout: string; stderr: string }>(
      "machine.exec",
      { argv: ["sh", "-c", LIST_SESSIONS, "sh", dir, String(MAX_SESSIONS)], ...(m ? { on: m } : {}), timeout: 30 },
      { timeoutMs: 40_000 },
    );
    if (r.code !== 0) throw new Error(b64text(r.stderr).trim() || "could not list the sessions");
    return parseSessions(b64text(r.stdout), current);
  }

  async resume(address: string, sessionId: string): Promise<void> {
    if (!isSessionId(sessionId)) throw new Error("not a session id");
    await this.send(address, `/resume ${sessionId}`);
  }

  /** The person looked at this agent's finished turn (item 4): label herdr.seen = turn, as the Herdr app does. */
  async markSeen(address: string): Promise<void> {
    const hc = this.need();
    let turn = this.builder.terminal(address)?.turn;
    if (typeof turn !== "number") turn = (await hc.call<{ turn?: number }>("terminal.get", { terminal: address })).turn;
    if (typeof turn !== "number") return;
    if (this.builder.terminal(address)?.labels?.["herdr.seen"] === String(turn)) return;
    await hc.call("terminal.label", { terminal: address, labels: { "herdr.seen": String(turn) } });
    this.builder.soon();
  }

  /** A new tab (or space) running a program in a folder, then its first prompt (item 9). */
  async startAgent(opts: { space?: string; machine?: string | null; folder: string; program: Program; prompt?: string }): Promise<string> {
    const address = await startAgent(this.need(), opts);
    this.builder.soon();
    return address;
  }

  /**
   * Search (item 31, phone first since hardening item 10): the copies on the phone at once (onLocal, offline
   * too), then the transcripts on their machines, one exec per machine, newest first; merged, phone hits first.
   */
  async search(query: string, opts: { address?: string; limit?: number; onLocal?: (hits: SearchHit[]) => void } = {}): Promise<SearchHit[]> {
    const q = query.trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
    const local = this.searchLocal(q, opts.address, limit);
    opts.onLocal?.(local);
    // not connected: what is on the phone is all there is
    const hc = this.hc?.alive && this.state.kind === "connected" ? this.hc : null;
    if (!hc) return local;
    // which agent follows which session (a hit there opens that agent)
    const sessions = new Map<string, string>();
    for (const f of this.feeds.values()) {
      const file = f.claudeFile;
      if (file) sessions.set(file.replace(/^.*\//, "").replace(/\.jsonl$/, ""), f.address);
    }
    let jobs: { machine: string | null; dirs: string[] }[];
    if (opts.address) {
      const file = this.feed(opts.address).claudeFile;
      const m = opts.address.includes("/") ? opts.address.slice(0, opts.address.indexOf("/")) : null;
      jobs = file ? [{ machine: m, dirs: [file.slice(0, file.lastIndexOf("/"))] }] : [];
    } else {
      const machines: (string | null)[] = [null, ...this.world.machines.filter((m) => m.name && m.connected).map((m) => m.name)];
      // each machine's default ~/.claude, plus the config folders its agents use (CLAUDE_CONFIG_DIR)
      const configs = new Map<string | null, Set<string>>();
      for (const f of this.feeds.values()) {
        const c = f.claudeConfig;
        if (!c) continue;
        const fm = f.address.includes("/") ? f.address.slice(0, f.address.indexOf("/")) : null;
        if (!configs.has(fm)) configs.set(fm, new Set());
        configs.get(fm)!.add(`cfg:${c}`);
      }
      jobs = machines.map((machine) => ({ machine, dirs: ["cfg:", ...(configs.get(machine) ?? [])] }));
    }
    const all = (await Promise.all(jobs.map((j) => searchMachine(hc, j.machine, q, limit, j.dirs, sessions).catch(() => [] as SearchHit[])))).flat();
    return mergeHits(local, all.sort((a, b) => b.time - a.time).slice(0, limit), q);
  }

  /** copies read from the phone for a search, for agents with no feed yet (offline, before the preload) */
  private searchCopies = new Map<string, { path: string; messages: ChatMessage[] } | null>();

  /** The conversations kept on the phone: each feed's messages, else its saved copy (or snapshot). Synchronous. */
  private searchLocal(q: string, address: string | undefined, limit: number): SearchHit[] {
    const addresses = address
      ? [address]
      : [...new Set([...this.world.agents.filter((a) => a.program.key === "claude" || a.program.key === "codex").map((a) => a.address), ...this.feeds.keys()])];
    const hits: SearchHit[] = [];
    for (const a of addresses) {
      let messages: readonly ChatMessage[] | undefined;
      let path: string | null = null;
      const f = this.feeds.get(a);
      if (f && !f.disposed && f.messages.length) {
        messages = f.messages;
        path = f.file;
        this.searchCopies.delete(a);
      } else if (this.seeds.get(a)?.length) messages = this.seeds.get(a);
      else if (this.chatStore) {
        if (!this.searchCopies.has(a)) {
          const c = this.chatStore.load(a);
          this.searchCopies.set(a, c && Array.isArray(c.transcript?.messages) ? { path: c.path, messages: c.transcript.messages } : null);
        }
        const c = this.searchCopies.get(a);
        if (c) ({ messages, path } = c);
      }
      if (!messages?.length) continue;
      const sessionId = path ? path.replace(/^.*\//, "").replace(/\.jsonl$/, "") : "";
      hits.push(...searchMessages(messages, q, { address: a, sessionId, machine: machineOf(a) }, limit));
    }
    return hits.sort((x, y) => y.time - x.time).slice(0, limit);
  }

  /** Slash commands and skills the agent can use (item 33). */
  async commands(address: string): Promise<SlashCommand[]> {
    const hc = this.need();
    const t = this.builder.terminal(address);
    const m = address.includes("/") ? address.slice(0, address.indexOf("/")) : null;
    return listCommands(hc, m, t ? programOf(t)?.key : undefined, t?.foreground?.cwd ?? t?.cwd, this.feeds.get(address)?.claudeConfig);
  }

  /** Writes every conversation's copy that changed, now (the app goes to the background). */
  flush(): void {
    for (const f of this.feeds.values()) f.flush();
  }

  /** What to save on the phone for an instant next start (item 7). */
  snapshot(): SessionSnapshot {
    const chats: Record<string, ChatMessage[]> = {};
    // small enough to save on every pause: no image bytes, tool output cut to 2 KB
    const lean = (m: ChatMessage): ChatMessage => ({
      ...m,
      blocks: m.blocks.map((b) =>
        b.kind === "image" ? { kind: "image", mediaType: b.mediaType } : b.kind === "tool" && b.result && b.result.text.length > 2048 ? { ...b, result: { ...b.result, text: b.result.text.slice(0, 2048) + "\n…" } } : b,
      ),
    });
    this.flush();
    // with a chat store every conversation has its own file: the snapshot only carries the world
    if (!this.chatStore) for (const [a, f] of this.feeds) if (f.messages.length) chats[a] = f.messages.slice(-SNAPSHOT_MESSAGES).map(lean);
    return { savedAt: Date.now(), world: this.world, chats };
  }

  /** This phone's push token, in the hub's `sacherd-push` document (item 1). */
  async registerPush(device: { platform: "ios" | "android"; token: string; name: string }): Promise<void> {
    await registerPushDoc(this.need(), device);
  }

  /** This phone off the hub's push list (not in the contract yet: `unregisterPush(token: string): Promise<void>`). */
  async unregisterPush(token: string): Promise<void> {
    await unregisterPushDoc(this.need(), token);
  }

  async keys(address: string, keys: string[]): Promise<void> {
    await this.need().call("terminal.keys", { terminal: address, keys }, { timeoutMs: 30_000 });
    this.builder.soon();
    this.feeds.get(address)?.stir();
  }

  /** The last message send() typed per terminal, and the one a Stop may have put back into the box (send). */
  private lastSent = new Map<string, string>();
  private stopped = new Map<string, string>();
  /** a stopped one taken out of the box by send(): it goes in front of the next message */
  private back = new Map<string, string>();

  async interrupt(address: string): Promise<void> {
    const last = this.lastSent.get(address);
    if (last) this.stopped.set(address, last);
    await this.need().call("terminal.interrupt", { terminal: address }, { timeoutMs: 30_000 });
    this.builder.soon();
    this.feeds.get(address)?.stir();
  }

  async put(address: string, name: string, bytes: Uint8Array): Promise<string> {
    if (bytes.length > PUT_MAX) throw new Error("files beside a terminal are at most 8 MB");
    const r = await this.need().call<{ path: string }>("terminal.put", { terminal: address, name, data: base64Encode(bytes) }, { timeoutMs: 120_000 });
    return r.path;
  }

  async read(address: string, lines = 0): Promise<string> {
    const r = await this.need().call<{ text: string }>("terminal.read", { terminal: address, lines }, { timeoutMs: 30_000 });
    return r.text ?? "";
  }

  /**
   * hc gives a terminal the size of its active viewer (last focused/typing: herdr-web, the Mac app, another phone)
   * and tells only watch-only viewers when it changes. So the screen comes from a watch-only attach with
   * `resize_notifications` (RESIZE before the repaint at that size, handed on with `onSize`), and keys, resize and
   * focus go on a normal attach whose output is dropped. A path without notifications (an old core): the normal
   * attach's output, as before.
   */
  async attach(address: string, opts: { cols: number; rows: number; history?: number }): Promise<TermStream> {
    const hc = this.need();
    const params = { terminal: address, cols: opts.cols, rows: opts.rows, history: Math.min(10_000, Math.max(0, Math.floor(opts.history ?? 500))) };
    const dataCbs: ((b: Uint8Array) => void)[] = [];
    const sizeCbs: ((cols: number, rows: number) => void)[] = [];
    const closeCbs: ((r: string) => void)[] = [];
    // output before the UI registered (the history replay comes at once) is held for it, sizes in order with it
    let held: (Uint8Array | [number, number])[] | null = [];
    let closedWith: string | null = null;
    let ch: Channel | null = null;
    let watch: Channel | null = null;
    const out = (x: Uint8Array | [number, number]) => {
      if (held) held.push(x);
      else if (x instanceof Uint8Array) for (const cb of dataCbs) cb(x);
      else for (const cb of sizeCbs) cb(x[0], x[1]);
    };
    const onClose = (reason: Record<string, unknown> | null) => {
      if (closedWith !== null) return;
      const code = typeof reason?.exit_code === "number" ? reason.exit_code : null;
      closedWith = code === null ? String(reason?.reason ?? "detached") : `exit ${code}`;
      ch?.close();
      watch?.close();
      for (const cb of closeCbs) cb(closedWith);
    };
    // the watch-only attach's frames come before its answer says whether hc notifies sizes: kept until then
    let watching: boolean | null = null;
    const early: (Uint8Array | [number, number])[] = [];
    const watched = (x: Uint8Array | [number, number]) => {
      if (watching === null) early.push(x);
      else if (watching) out(x);
    };
    let w: { result: { resize_notifications?: boolean }; channel: Channel } | null = null;
    try {
      w = await hc.open<{ resize_notifications?: boolean }>(
        "terminal.attach",
        { ...params, observe: true, resize_notifications: true },
        { onData: (b) => watched(b), onResize: (c, r) => watched([c, r]), onClose },
      );
    } catch {
      // an old core without observe: the normal attach alone
    }
    watching = w?.result?.resize_notifications === true;
    if (w && !watching) w.channel.close();
    if (watching) {
      watch = w!.channel;
      for (const x of early.splice(0)) out(x);
    }
    try {
      ({ channel: ch } = await hc.open("terminal.attach", params, { onData: (b) => !watching && out(b), onClose }));
    } catch (e) {
      watch?.close();
      throw e;
    }
    if (closedWith !== null) ch.close();
    return {
      onData(cb) {
        dataCbs.push(cb);
        if (held) {
          const h = held;
          held = null;
          for (const x of h) out(x);
        }
      },
      onSize(cb) {
        sizeCbs.push(cb);
      },
      onClose(cb) {
        closeCbs.push(cb);
        if (closedWith !== null) cb(closedWith);
      },
      write: (bytes) => ch!.write(typeof bytes === "string" ? utf8Encode(bytes) : bytes),
      resize: (cols, rows) => {
        if (cols > 0 && rows > 0) ch!.resize(cols, rows);
      },
      focus: (on) => ch!.focus(on),
      close: () => {
        ch!.close();
        watch?.close();
      },
    };
  }

  typeInto(address: string, text: string, was: string): Promise<void> {
    return this.inTurn(address, () =>
      this.withBox(address, async (box) => {
        const held = (await box?.read()) ?? null;
        if (!box || held === null || FOLDED.test(held)) throw new HcError("box", "the agent's input box cannot be followed");
        const writes = boxEdit(held, was, text);
        if (writes.length) await box.type(writes);
        if (!(await box.shows((h) => sameInput(h, text)))) throw new HcError("box", "the agent's input box does not show what was typed");
      }),
    );
  }

  async machineAdd(target: string, name?: string): Promise<void> {
    await files.machineAdd(this.need(), target, name);
    this.builder.soon();
  }

  async machineRename(name: string, to: string): Promise<void> {
    await this.need().call("machine.rename", { machine: name, new_name: to });
    this.builder.soon();
  }

  async machineRemove(name: string): Promise<void> {
    await this.need().call("machine.rm", { machine: name });
    this.builder.soon();
  }

  async hubPublicKey(): Promise<string> {
    return files.hubPublicKey(this.need());
  }

  async machineLoad(machine: string | null): Promise<MachineLoad> {
    return files.machineLoad(this.need(), machine);
  }

  async ls(machine: string | null, path: string): Promise<FileEntry[]> {
    return files.ls(this.need(), machine, path);
  }

  async readFile(machine: string | null, path: string, opts?: { offset?: number; length?: number }): Promise<Uint8Array> {
    return files.readFile(this.need(), machine, path, opts);
  }

  async fileSize(machine: string | null, path: string): Promise<number> {
    return files.fileSize(this.need(), machine, path);
  }

  async upload(machine: string | null, dir: string, name: string, bytes: Uint8Array, onProgress?: (sent: number) => void): Promise<string> {
    return files.upload(this.need(), machine, dir, name, bytes, onProgress);
  }

  async remove(machine: string | null, path: string): Promise<void> {
    return files.remove(this.need(), machine, path);
  }

  async zip(machine: string | null, path: string): Promise<string> {
    return files.zip(this.need(), machine, path);
  }

  close() {
    if (this.ended) return;
    this.ended = true;
    if (this.retry) clearTimeout(this.retry);
    clearInterval(this.watchdog);
    for (const f of this.feeds.values()) f.close();
    this.feeds.clear();
    this.builder.stop();
    const hc = this.hc;
    this.hc = null;
    hc?.close();
    this.setState({ kind: "closed" });
    this.listeners.clear();
  }
}

/** What chat() hands out: the shared feed, with this view's own subscriptions (close() drops only those). */
class FeedView implements ChatFeed {
  private subs = new Set<() => void>();
  /** this view's watch on the feed (null: not watching) */
  private unwatch: (() => void) | null = null;
  constructor(
    private feed: AgentChat,
    /** the link, checked before an answer is typed */
    private live: () => Promise<unknown>,
  ) {}
  get messages() {
    return this.feed.messages;
  }
  get loading() {
    return this.feed.loading;
  }
  get available() {
    return this.feed.available;
  }
  get prompt() {
    return this.feed.prompt;
  }
  get activity() {
    return this.feed.activity;
  }
  get meta() {
    return this.feed.meta;
  }
  get todos() {
    return this.feed.todos;
  }
  get partial() {
    return this.feed.partial;
  }
  get typed() {
    return this.feed.typed;
  }
  get readError() {
    return this.feed.readError;
  }
  get freshAt() {
    return this.feed.freshAt;
  }
  async choose(index: number | null, text?: string) {
    await this.live();
    return this.feed.choose(index, text);
  }
  /** extra (not in the contract yet): older messages still loading in the background */
  get backfilling(): boolean {
    return this.feed.backfilling;
  }
  subscribe(cb: () => void) {
    const off = this.feed.subscribe(cb);
    this.subs.add(off);
    return () => {
      off();
      this.subs.delete(off);
    };
  }
  loadEarlier() {
    return this.feed.loadEarlier();
  }
  watch(on: boolean) {
    if (on && !this.unwatch) this.unwatch = this.feed.watch();
    else if (!on && this.unwatch) {
      this.unwatch();
      this.unwatch = null;
    }
  }
  close() {
    this.watch(false);
    for (const off of this.subs) off();
    this.subs.clear();
  }
}
