// Copied verbatim from herdr-app src/core/contract.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// The contract between the parts of Sac Herd. UI (src/app, src/ui), the herdr-core client (src/core)
// and the native SSH module (modules/sacherd-ssh) only meet through these types.
// Change it only together with every side that uses it.

import type { World } from "./world";

export type * from "./world";

// ---------------------------------------------------------------------------------------------
// Connection settings, entered in the app, kept on the phone only.

/** Saved in the clear (expo-secure-store too, but nothing secret in it). */
export type Profile = {
  id: string;
  /** what the user calls this host, e.g. "home" */
  name: string;
  host: string;
  port: number;
  user: string;
  /** run on the host after login; speaks herdr-core's protocol on stdin/stdout */
  command: string; // default "hc connect"
  /** "ssh" = plain TCP; "cloudflare" = SSH inside wss://<cfHostname> through Cloudflare Access */
  transport: "ssh" | "cloudflare";
  cfHostname?: string;
  /** host key fingerprint seen on first connect (SHA256:...), checked on every later one */
  hostKey?: string;
};

/** Secret: expo-secure-store, behind Face ID / fingerprint. */
export type ProfileSecrets = {
  /** OpenSSH private key text (-----BEGIN OPENSSH PRIVATE KEY-----) */
  privateKey: string;
  passphrase?: string;
  cfClientId?: string;
  cfClientSecret?: string;
};

/** herdr-web's Docker container (the usual hub); a plain host with hc installed uses "hc connect" */
export const DEFAULT_COMMAND = "docker exec -i herdr-web herdr-core connect";

// ---------------------------------------------------------------------------------------------
// Transport: a byte pipe to `hc connect` on the host. Native module modules/sacherd-ssh makes one.

export interface ByteTransport {
  write(bytes: Uint8Array): void;
  /** called for every chunk the remote command writes to stdout */
  onData(cb: (bytes: Uint8Array) => void): void;
  /** called once: the pipe ended (reason = why, for the UI) */
  onClose(cb: (reason: string) => void): void;
  close(): void;
}

export type ConnectResult = {
  transport: ByteTransport;
  /** SHA256:... of the host key this connection saw */
  hostKey: string;
};

export type Connect = (profile: Profile, secrets: ProfileSecrets) => Promise<ConnectResult>;

// ---------------------------------------------------------------------------------------------
// Chat: an agent's conversation, read from its own transcript (Claude Code .jsonl).

export type ChatBlock =
  | { kind: "text"; text: string } // markdown
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      id: string;
      name: string; // Bash, Read, Edit, ...
      /** one line for the collapsed row: the command, the file, the pattern */
      summary: string;
      input: unknown;
      /** filled when its result arrives */
      result?: { text: string; isError: boolean };
      /** Task / Agent tool: the subagent's progress from its sidechain entries */
      subagent?: { messages: number; lastTool?: string; done: boolean };
    }
  | { kind: "image"; mediaType: string; base64?: string };

export type ChatMessage = {
  id: string;
  role: "user" | "assistant" | "system";
  /** ms epoch */
  time: number;
  blocks: ChatBlock[];
};

export type ChatMeta = {
  /** e.g. "claude-opus-5-5" */
  model?: string;
  /** 0-100: last turn's input + cache tokens vs the model's context window */
  contextPct?: number;
  /** "default" | "acceptEdits" | "plan" | "bypassPermissions" | ... as Claude Code writes it */
  mode?: string;
  /** Claude Code's effort ("low" | "medium" | "high" | "xhigh" | "max"), from its last answer */
  effort?: string;
};

export type TodoItem = { text: string; status: "pending" | "in_progress" | "completed" };

/** A slash command or skill available to an agent (from ~/.claude and the project's .claude on its machine). */
export type SlashCommand = { name: string; description?: string; source: "builtin" | "user" | "project" | "skill" };

/** One match of a search across agents' transcripts. local = found in the copy on this phone (no machine asked). */
export type SearchHit = { address?: string; sessionId: string; title?: string; machine: string | null; text: string; time: number; local?: boolean };

/** What a session saved on the phone to paint instantly next time (World + each agent's last messages). */
export type SessionSnapshot = { savedAt: number; world: World; chats: Record<string, ChatMessage[]> };

/** A past Claude Code session of an agent's folder (for the resume picker). */
export type PastSession = {
  id: string;
  /** Claude Code's own title for it (ai-title), else the first prompt */
  title: string;
  /** the last thing the user asked in it */
  lastPrompt?: string;
  /** ms epoch of the last write */
  mtime: number;
  /** user + assistant messages in it */
  messages?: number;
  /** the session the agent is in right now */
  current?: boolean;
};

/** What a working agent shows on its screen right now. */
export type ChatActivity = {
  /** the verb / status text, e.g. "Herding…", "Running tests…" */
  line: string;
  /** as the agent prints it, e.g. "13s", "1m 05s" */
  elapsed?: string;
  /** the rest, e.g. "↓ 1.3k tokens" */
  detail?: string;
  /** the tool running now, when the screen shows one (e.g. "Bash(npm test)") */
  tool?: string;
};

/** What the agent is waiting on, read from its screen while its status is "blocked". */
export type ChatPrompt = {
  question: string;
  /** each option = the keys that pick it (terminal.keys names: "1", "enter", "esc", "down") */
  options: { label: string; keys: string[]; /** AskUserQuestion's option description, from the transcript */ description?: string }[];
  /** the pending tool call this prompt approves (Bash command, Edit diff, ExitPlanMode plan), from the transcript */
  tool?: Extract<ChatBlock, { kind: "tool" }>;
  /** AskUserQuestion with several answers allowed: options toggle with their keys, confirm with `submitKeys` */
  multiSelect?: boolean;
  submitKeys?: string[];
  /** the option that means "No, and tell the agent what to do instead" (typing while the prompt is open picks it first) */
  tellInsteadKeys?: string[];
  /** Claude Code's sign-in screen: the link to open, and whether it waits for the code pasted back */
  login?: { url: string; code: boolean };
};

export interface ChatFeed {
  readonly messages: ChatMessage[];
  /** true until the first read finished (transcript found and its last messages parsed, or known missing):
   *  the UI shows a loader, never "no chat", while this is true */
  readonly loading: boolean;
  /** true while older messages still load in the background after the first (fast) paint */
  readonly backfilling?: boolean;
  /** false when there is no transcript (not Claude Code / Codex, or not found yet) */
  readonly available: boolean;
  readonly prompt: ChatPrompt | null;
  /** while the agent works: its live status line read from its screen (Claude Code's spinner line, Codex's
   *  "Working" line), e.g. { line: "Herding…", elapsed: "13s", detail: "↓ 1.3k tokens" }; null when not working */
  readonly activity: ChatActivity | null;
  /** model / context / permission mode, from the transcript (null = unknown yet) */
  readonly meta: ChatMeta | null;
  /** the latest TodoWrite list (null = none in this session) */
  readonly todos: TodoItem[] | null;
  /** while working: the answer being written right now, read from the screen (not yet in the transcript) */
  readonly partial: string | null;
  /** while watched (Claude Code): what is typed in the agent's input box, from its live screen; null = unknown
   *  (no box, a question is open, a folded paste in it, the screen not followed) */
  readonly typed?: string | null;
  /** fires on any change of messages / prompt / available. Subscribing alone does not make the feed read faster */
  subscribe(cb: () => void): () => void;
  /** this view is on screen now (chat shown, screen focused, app in the foreground): the feed reads fast and
   *  follows the screen live while on; false (and close()) stops this view's watch */
  watch(on: boolean): void;
  /** why the transcript can't be read right now (machine offline, reconnecting); it keeps retrying. null = fine */
  readonly readError?: string | null;
  /** `messages` has all that was in the transcript at this time (ms; 0 = not read yet): only then "not there" means it */
  readonly freshAt: number;
  /** pick prompt option `index` (re-reads the screen first so the keys are right). With `text`: picks the
   *  "tell it what to do instead" option, then sends the text */
  choose(index: number | null, text?: string): Promise<void>;
  /** older messages; resolves false when there are no more */
  loadEarlier(): Promise<boolean>;
  close(): void;
}

// ---------------------------------------------------------------------------------------------
// Terminal stream (terminal.attach).

export interface TermStream {
  /** program output, raw bytes for xterm.js; the first chunk is the history replay */
  onData(cb: (bytes: Uint8Array) => void): void;
  /**
   * The shared terminal's size now (hc's RESIZE, in order with the output; register before onData). Another viewer
   * may be the active one, and the program then draws for its size. Never called on a path without notifications.
   */
  onSize?(cb: (cols: number, rows: number) => void): void;
  onClose(cb: (reason: string) => void): void;
  /** keys typed, raw bytes */
  write(bytes: Uint8Array | string): void;
  resize(cols: number, rows: number): void;
  focus(on: boolean): void;
  close(): void;
}

// ---------------------------------------------------------------------------------------------
// Session: everything the UI needs from one host. src/core makes the real one; src/core/mock.ts a fake one.

export type SessionState =
  | { kind: "connecting" }
  | { kind: "connected"; version: string }
  | { kind: "reconnecting"; reason: string; attempt: number }
  | { kind: "failed"; reason: string } // wrong key, host key changed, refused: no retry
  | { kind: "closed" };

/** herdr-web's /api/do commands (server/layout.ts), same names and args. */
export type LayoutCommand =
  | { command: "space.new"; args: { machine: string | null } }
  | { command: "tab.new"; args: { space: string } }
  | { command: "tab.close"; args: { id: string } }
  | { command: "space.rename"; args: { id: string; name: string } }
  | { command: "tab.rename"; args: { id: string; name: string } }
  | { command: "agent.unread"; args: { terminal: string } }
  | { command: "space.move"; args: { id: string; to: number } }
  | { command: "tab.move"; args: { id: string; to: number } }
  | { command: "pane.swap"; args: { pane: string; target: string } };

/** One row of a folder listing (herdr-web server/files.ts). */
export type FileEntry = {
  name: string;
  /** absolute path on its machine */
  path: string;
  dir: boolean;
  size: number;
  /** ms epoch */
  mtime: number;
  link?: boolean;
};

/** A machine's load (herdr-web /api/load): percent 0-100, disk = the fullest /dev/* filesystem. */
export type MachineLoad = { cpu: number; mem: number; disk: number };

export interface HerdrSession {
  readonly state: SessionState;
  readonly world: World;
  /** SHA256:... host key seen by the current connection; the UI saves it to Profile.hostKey on first connect */
  readonly hostKey?: string | null;
  /** the hub's herdr-core id (hello `core.id`), null before the first hello: a push names its hub with it */
  readonly coreId?: string | null;
  /** the terminal's `turn` (terminal.list) at the last refresh; undefined = not known */
  turnOf?(address: string): number | undefined;
  /** fires on any change of state or world */
  subscribe(cb: () => void): () => void;

  do(cmd: LayoutCommand): Promise<void>;

  chat(address: string): ChatFeed;
  /** paste + Enter (terminal.send), once the link answers and the agent's box is seen empty.
   *  true = a stopped message (Claude Code put it back into the box) went in front of this one.
   *  Rejects with `kind` "unsent" (the link) or "box" (the agent's box) when nothing was typed; "timeout" / "closed" =
   *  it may have arrived (`joined` on the error: as above) */
  send(address: string, text: string): Promise<boolean | void>;
  /** the agent's screen and its input box ("" = empty, null = not on screen, missing = not Claude Code), read now */
  look(address: string): Promise<{ text: string; box?: string | null }>;
  /** Claude Code's ctrl+enter: it reads its queued messages now. It would submit what is in its box with them, so the box
   *  is emptied first; rejects without pressing when it is not seen empty */
  sendQueued(address: string): Promise<void>;
  /** makes the agent's input box hold `text`, no Enter (`was` = the exact text put there last). Resolves only once its
   *  screen shows it; rejects = what the box holds is not known. Missing = no chat <-> terminal sync */
  typeInto?(address: string, text: string, was: string): Promise<void>;
  /** how often the app itself emptied this box (send, sendQueued): a box emptied since is not the person's doing */
  boxTaken?(address: string): number;
  /** named keys (terminal.keys): "enter", "esc", "up", "ctrl+c", "1" */
  keys(address: string, keys: string[]): Promise<void>;
  interrupt(address: string): Promise<void>;
  /** past sessions of this agent's folder on its machine, newest first (Claude Code; [] when unknown) */
  sessions(address: string): Promise<PastSession[]>;
  /** the app came to the foreground: check the link now (3 s), redial at once if dead */
  wake(): void;
  /** re-read the world now (pull to refresh); reconnects only when not connected */
  refresh(): Promise<void>;
  /** the user looked at this agent's finished turn (sets herdr.seen = turn, like the Herdr app) */
  markSeen(address: string): Promise<void>;
  /** a new tab running a program in a folder, optionally sending a first prompt; resolves the new terminal address */
  startAgent(opts: { space?: string; machine?: string | null; folder: string; program: "claude" | "claude-resume" | "codex" | "shell"; prompt?: string }): Promise<string>;
  /** search agents' conversations (all agents when address is omitted): first the copies on this phone
   *  (instant, offline too: handed to onLocal at once, `local: true`), then the transcripts on their machines
   *  (skipped when not connected). Resolves both, phone hits first, machine hits already found on the phone dropped */
  search(query: string, opts?: { address?: string; limit?: number; onLocal?: (hits: SearchHit[]) => void }): Promise<SearchHit[]>;
  /** slash commands and skills the agent can use */
  commands(address: string): Promise<SlashCommand[]>;
  /** what to save on the phone for an instant next start */
  snapshot(): SessionSnapshot;
  /** write what changed in the chats' copies on the phone, now (optional: the mock keeps none) */
  flush?(): void;
  /** register this phone for push (Needs you / Done) on the hub: platform token stored in a herdr-core document */
  registerPush(device: { platform: "ios" | "android"; token: string; name: string }): Promise<void>;
  /** remove this phone from the hub's push list */
  unregisterPush(token: string): Promise<void>;
  /** switch the agent to that session (`/resume <id>`); its ChatFeed follows within ~1 s */
  resume(address: string, sessionId: string): Promise<void>;
  /** a file beside the terminal (terminal.put); resolves the path it landed at */
  put(address: string, name: string, bytes: Uint8Array): Promise<string>;
  /** screen + history as text (terminal.read) */
  read(address: string, lines?: number): Promise<string>;

  attach(address: string, opts: { cols: number; rows: number; history?: number }): Promise<TermStream>;

  machineAdd(target: string, name?: string): Promise<void>;
  machineRename(name: string, to: string): Promise<void>;
  machineRemove(name: string): Promise<void>;
  /** the hub's own ssh public key, to authorize on a machine before machineAdd */
  hubPublicKey(): Promise<string>;
  /** machine = null: the hub itself */
  machineLoad(machine: string | null): Promise<MachineLoad>;

  // Files on a machine (herdr-web files panel). Big files go in pieces: read/write with offset.
  ls(machine: string | null, path: string): Promise<FileEntry[]>;
  readFile(machine: string | null, path: string, opts?: { offset?: number; length?: number }): Promise<Uint8Array>;
  fileSize(machine: string | null, path: string): Promise<number>;
  /** into a folder; never overwrites (name-2.ext on a clash); resolves the final path. onProgress = bytes sent */
  upload(machine: string | null, dir: string, name: string, bytes: Uint8Array, onProgress?: (sent: number) => void): Promise<string>;
  /** asks nothing: the UI asks first. Refuses "/" and top-level folders */
  remove(machine: string | null, path: string): Promise<void>;
  /** zips a folder on its machine; resolves the zip's path (then readFile it) */
  zip(machine: string | null, path: string): Promise<string>;

  close(): void;
}
