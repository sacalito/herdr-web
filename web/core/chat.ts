// Copied verbatim from herdr-app src/core/chat.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// ChatFeed: an agent's conversation, read from its own transcript on its machine (hc machine.exec),
// followed by polling for new bytes, plus the question it is blocked on (read from its screen).
//
// Claude Code: the terminal's foreground pid -> <config>/sessions/<pid>.json ({sessionId, cwd})
//   -> <config>/projects/<cwd, every non-alphanumeric char as "-">/<sessionId>.jsonl
//   (else any <config>/projects/*/<sessionId>.jsonl: Claude Code shortens very long folder names).
// <config> = the terminal's label claude.config_dir, else the CLAUDE_CONFIG_DIR of that pid (/proc/<pid>/environ,
//   on a Mac `ps eww`), else ~/.claude (2026-12-02: agents with their own config dir had no chat).
// Codex (a heuristic: codex names no pid anywhere): the rollout file the codex process or a child holds
//   open (/proc/<pid>/fd), else among ~/.codex/sessions/**/rollout-*.jsonl written since the process
//   started (ps etimes, GNU find), the newest one with a user message whose session_meta cwd is the
//   terminal's folder, else the newest with a user message, else the newest. Two codex processes on
//   one machine can be mixed up, and an empty /new session shows the previous one.
// Local first: a copy of the conversation is kept on the phone (ChatStore: the parsed messages and the
// byte offset they go up to). A feed shows that copy at once; when the transcript on the machine is
// still the same file it goes on from the saved offset: only the new bytes are read.
// Reading without a copy: the file's last 48 KB first (published at once), older messages backfilled
// in the background. Then only the new bytes (`tail -c +N`), when something happens: the hub's events
// (status, turn, title of this terminal) and what is sent from here wake the feed. A watched feed
// long-polls while its agent is lively (working, blocked, or stirred in the last 10 s: one exec waits
// up to 15 s on the machine for the file to grow or the sessionId to change) and reads nothing while it
// is quiet (a check every 15 s). Unwatched ones read every 20 s while the agent works, else only when
// their terminal changed (status, turn, title) or every 3 min, keeping the newest 300 messages. loadEarlier() goes back a page at a time. A new session in the same
// terminal (/clear, /resume) starts the feed over. A failed read keeps the chat and retries (readError).
// The screen is read (terminal.read) for a blocked agent's question. A watched agent that works or
// waits is followed live instead (src/core/screen.ts: terminal.attach as an observer into a headless
// xterm, its text at most every 150 ms: activity line, the answer being written, the question); when
// that cannot run, its screen is read about every second. Never otherwise.
// Watched = a view that is on screen said so (watch(true): the chat shown, the app in the foreground);
// a view that only subscribes (a Home row, a notification's answer) reads at the unwatched pace.
import type { ChatActivity, ChatFeed, ChatMessage, ChatMeta, ChatPrompt, TodoItem } from "./contract";
import { SUBMIT, unsent, type HcClient } from "./hc";
import { base64Decode, b64text, concat, utf8Decode } from "./bytes";
import { Transcript, parseLines, type TranscriptState } from "./transcript";
import { enrichPrompt, keysOnScreen, parseActivity, parseContinue, parseLogin, parsePartial, parsePrompt, parseResumePicker, parseSelectMenu, parseSetup, squash } from "./prompt";
import { machineOf, programOf, statusOf, type HcTerminal } from "./world-builder";
import { ScreenStream } from "./screen";

/** first paint: this much of the file's end, extended (backwards) until it holds 2 messages */
const FIRST_TAIL = 48 * 1024;
const FIRST_MIN_MESSAGES = 2;
/** then the background backfill: growing pieces back to this many messages (or the file start) */
export const FIRST_MESSAGES = 300;
const BACKFILL_FIRST_PIECE = 256 * 1024;
const BACKFILL_MAX_PIECE = 4 * 1024 * 1024;
const MAX_BACKFILL_READ = 64 * 1024 * 1024;
/** an unwatched feed keeps only the newest messages (loadEarlier pages back again when watched) */
export const KEEP_MESSAGES = 300;
const PAGE_MESSAGES = 100;
/** bytes per read (hc exec output is capped at 8 MB) */
const CHUNK = 1024 * 1024;
/** a transcript line longer than this (a huge pasted image) is dropped */
const MAX_LINE = 16 * 1024 * 1024;
const MAX_FIRST_READ = 8 * 1024 * 1024;
const MAX_PAGE_READ = 24 * 1024 * 1024;
/** watched (a view on screen): working / blocked agents, others */
const WATCHED_FAST_MS = 1_000;
const WATCHED_MS = 2_000;
/** watched and quiet (no event, nothing sent, not working): nothing to read; looked at this often anyway */
const WATCHED_QUIET_MS = 15_000;
/** a hub event or a send keeps a feed lively this long */
const STIR_MS = 10_000;
/** unwatched: working agents; blocked; idle / done ones are read only when their terminal changed */
const BG_WORKING_MS = 20_000;
const BG_BLOCKED_MS = 10_000;
const BG_IDLE_MS = 20_000;
/** an unwatched idle agent whose terminal did not change is still read this often */
const BG_SAFETY_MS = 180_000;
/** the transcript is located again every this many reads (Claude's sessionId is also checked on every read) */
const RESOLVE_EVERY = 10;
/** after a slash command (/clear, /new...): read every 500 ms for up to 10 s, until the session changes */
const BURST_MS = 500;
const BURST_FOR_MS = 10_000;
/** a watched feed's long-poll: one exec waits this long on the machine for the transcript to grow */
const LONG_POLL_S = 15;
const LONG_POLL_CODEX_S = 5;
/** a watched feed's screen reads while the agent works / waits (when the live screen cannot run) */
const SCREEN_MS = 1_000;
/** a watched Claude Code with no transcript yet (first run, sign-in): its screen is looked at this often */
const SETUP_MS = 2_000;
/** after a card on an idle agent was answered, its screen is still looked at this long (the next screen of /login) */
const SCREEN_AFTER_ANSWER_MS = 60_000;
/** subagent progress, while watched and a Task / Agent call is open */
const SUBAGENTS_MS = 4_000;
/** a live screen that failed or ended on its own: screen reads, then another try after this long */
const STREAM_RETRY_MS = 30_000;

/** Runs hc calls at most `max` at a time; urgent ones (a watched feed) jump the queue. */
export class Limiter {
  private running = 0;
  private queue: { fn: () => void; urgent: boolean }[] = [];
  /** calls started, for measuring */
  started = 0;
  constructor(readonly max = 3) {}
  run<T>(fn: () => Promise<T>, urgent = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const go = () => {
        this.running++;
        this.started++;
        fn()
          .then(resolve, reject)
          .finally(() => {
            this.running--;
            this.queue.shift()?.fn();
          });
      };
      if (this.running < this.max) go();
      else if (urgent) {
        const i = this.queue.findIndex((q) => !q.urgent);
        this.queue.splice(i < 0 ? this.queue.length : i, 0, { fn: go, urgent });
      } else this.queue.push({ fn: go, urgent });
    });
  }
}

/** Bump when what the parser makes of a transcript changes: older copies are then read again from the machine. */
export const CHAT_COPY_VERSION = 1;
/** messages kept in the copy on the phone */
export const COPY_MESSAGES = 300;
/** the copy is written this long after a change (and on flush()) */
const SAVE_AFTER_MS = 4_000;

/** A conversation as kept on the phone: the parsed transcript and where in its file it stands. */
export type ChatCopy = {
  v: number;
  savedAt: number;
  /** the transcript file on the agent's machine: another path = another conversation */
  path: string;
  /** bytes [low, end) of that file are in `transcript`; both are line starts */
  low: number;
  end: number;
  skipHead?: boolean;
  skipTail?: boolean;
  transcript: TranscriptState;
};

/** Where copies live (the phone's storage; src/ui/chat-copies.ts). All of it synchronous and never throws. */
export type ChatStore = {
  load(address: string): ChatCopy | null;
  save(address: string, copy: ChatCopy): void;
  remove(address: string): void;
};

export type ChatDeps = {
  /** the live connection, null while reconnecting */
  hc: () => HcClient | null;
  /** the terminal as the last terminal.list saw it */
  terminal: (address: string) => HcTerminal | undefined;
  /** shared by every feed of a session (default: no limit) */
  limiter?: Limiter;
  /** the copies kept on the phone (none: every start reads the transcript again) */
  store?: ChatStore;
};

type Found = { format: "claude" | "codex"; path: string; size: number };

const on = (m: string | null) => (m ? { on: m } : {});

/**
 * Claude Code's config folder of a pid (shell function `cfgof <pid>`): $lab (the terminal's claude.config_dir
 * label, may be empty), else the process's CLAUDE_CONFIG_DIR, else ~/.claude.
 */
export const CLAUDE_CFG = String.raw`cfgof() { c="$lab"
  if [ -z "$c" ] && [ -r "/proc/$1/environ" ]; then c=$(tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n 's/^CLAUDE_CONFIG_DIR=//p' | head -n 1)
  elif [ -z "$c" ]; then c=$(ps eww -o command= -p "$1" 2>/dev/null | sed -n 's/.* CLAUDE_CONFIG_DIR=//p' | sed 's/ [A-Za-z_][A-Za-z0-9_]*=.*//' | head -n 1); fi
  [ -n "$c" ] || c="$HOME/.claude"; printf '%s' "$c" | sed 's#/*$##'; }
`;

/**
 * The top-level sessionId of a Claude sessions/<pid>.json (shell function `sidin <file>`): the FIRST one. Claude Code
 * 2.1.345+ also lists older sessionIds there (`formerNames`, after a rename), last on the line (2026-12-11: a greedy
 * sed took one of those, so a /clear was never noticed).
 */
export const CLAUDE_SID = String.raw`sidin() { grep -o '"sessionId" *: *"[A-Za-z0-9_-]*"' "$1" 2>/dev/null | head -n 1 | sed 's/.*"\([A-Za-z0-9_-]*\)"$/\1/'; }
`;

/**
 * One exec: the Claude session file of the first pid that has one -> its transcript path + size.
 * Exit 4 (sessionId known, file not written yet): the path it will have, size -1. Exit 3: nothing.
 * args: the claude.config_dir label (may be empty), then the pids.
 */
export const CLAUDE_FIND = CLAUDE_CFG + CLAUDE_SID + String.raw`lab="$1"; shift
s=""; d=""; for p in "$@"; do d=$(cfgof "$p"); [ -f "$d/sessions/$p.json" ] && { s="$d/sessions/$p.json"; break; }; done
[ -n "$s" ] || exit 3
sid=$(sidin "$s")
[ -n "$sid" ] || exit 3
f=$(ls -t "$d"/projects/*/"$sid".jsonl 2>/dev/null | head -n 1)
if [ -n "$f" ]; then printf '%s\n' "$f"; wc -c < "$f"; exit 0; fi
cwd=$(grep -o '"cwd" *: *"[^"]*"' "$s" | head -n 1 | sed 's/^"cwd" *: *"//; s/"$//')
[ -n "$cwd" ] || exit 3
printf '%s/projects/%s/%s.jsonl\n-1\n' "$d" "$(printf %s "$cwd" | tr -c 'A-Za-z0-9' '-')" "$sid"; exit 4`;
const CODEX_FIND = String.raw`cwd="$1"; pin="$2"; shift 2
d="$HOME/.codex/sessions"
# a file picked after a /new stays until a newer one appears
if [ -n "$pin" ] && [ -f "$pin" ] && [ -z "$(find "$d" -name 'rollout-*.jsonl' -newer "$pin" 2>/dev/null | head -n 1)" ]; then printf '%s\n' "$pin"; wc -c < "$pin"; exit 0; fi
for p in "$@"; do for c in "$p" $(pgrep -P "$p" 2>/dev/null); do
  for fd in /proc/"$c"/fd/*; do l=$(readlink "$fd" 2>/dev/null) || continue
    case "$l" in */rollout-*.jsonl) printf '%s\n' "$l"; wc -c < "$l"; exit 0;; esac
  done
done; done
[ -d "$d" ] || exit 3
e=$(ps -o etimes= -p "$1" 2>/dev/null | tr -d ' ')
if [ -n "$e" ]; then list=$(find "$d" -name 'rollout-*.jsonl' -newermt "@$(( $(date +%s) - e - 5 ))" 2>/dev/null)
else list=$(find "$d" -name 'rollout-*.jsonl' -mtime -2 2>/dev/null); fi
[ -n "$list" ] || exit 3
best=""; talk=""
for f in $(ls -t $list); do
  grep -q '"role":"user"' "$f" || continue
  [ -n "$talk" ] || talk="$f"
  head -n 1 "$f" | grep -qF "\"cwd\":\"$cwd\"" && { best="$f"; break; }
done
[ -n "$best" ] || best="$talk"
[ -n "$best" ] || best=$(ls -t $list | head -n 1)
printf '%s\n' "$best"; wc -c < "$best"`;
const READ_RANGE = `tail -c +"$2" "$1" | head -c "$3"`;
/**
 * Every read: line 1 = the sessionId in <config>/sessions/<pid>.json of the first pid that has one
 * (<config> = the folder above the transcript's projects/<folder>/)
 * (empty for Codex: no pids given), line 2 = the file's size (-1: not written yet), then the new bytes.
 * Codex (`want` = "codex:<cwd>", no pids): line 1 = a rollout file of that folder newer than this one (Codex
 * names no session anywhere: a /clear or /new shows up only as a new file), else empty.
 * Long-poll (item 5): with wait > 0 it first waits up to `wait` seconds (checking every 0.25 s) for the
 * file to grow past `from` or the sessionId to stop being `want` (a /clear), all inside one exec.
 */
export const READ_NEW = CLAUDE_SID + String.raw`f="$1"; from="$2"; max="$3"; wait="$4"; want="$5"; shift 5
cfg=$(dirname "$(dirname "$(dirname "$f")")")
case "$want" in codex:*)
  cwd=$(printf %s "$want" | sed 's/^codex://'); want="codex"
  sidof() { for g in $(find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -newer "$f" 2>/dev/null); do head -n 1 "$g" | grep -qF "\"cwd\":\"$cwd\"" && { printf '%s' "$g"; return; }; done; }
  set -- codex;;
*) sidof() { for p in "$@"; do s="$cfg/sessions/$p.json"; [ -f "$s" ] && { sidin "$s"; return; }; done; };;
esac
sz() { if [ -f "$f" ]; then wc -c < "$f" | tr -d ' '; else echo -1; fi; }
n=0; lim=$((wait * 4))
while [ "$n" -lt "$lim" ]; do
  [ "$(sz)" -ge "$from" ] && break
  if [ $((n % 4)) -eq 0 ] && [ -n "$want" ] && [ $# -gt 0 ]; then s=$(sidof "$@"); [ -n "$s" ] && [ "$s" != "$want" ] && break; fi
  sleep 0.25; n=$((n + 1))
done
printf '%s\n' "$(sidof "$@")"
if [ -f "$f" ]; then wc -c < "$f" && tail -c +"$from" "$f" | head -c "$max"; else echo -1; fi`;
/** Codex after a /new: the newest rollout file written since the command (this folder's first). */
export const CODEX_SINCE = String.raw`cwd="$1"; since="$2"
list=$(find "$HOME/.codex/sessions" -name 'rollout-*.jsonl' -newermt "@$since" 2>/dev/null)
[ -n "$list" ] || exit 3
best=""
for f in $(ls -t $list); do head -n 1 "$f" | grep -qF "\"cwd\":\"$cwd\"" && { best="$f"; break; }; done
[ -n "$best" ] || best=$(ls -t $list | head -n 1)
printf '%s\n' "$best"; wc -c < "$best"`;
/**
 * Subagents of a Claude session (item 29): <project dir>/<session>/subagents/agent-*.jsonl, each with a
 * .meta.json naming the Task / Agent tool call. Per agent: toolUseId, finished, message lines, last tool.
 */
const SUBAGENTS = String.raw`cd "$1" 2>/dev/null || exit 0
for m in *.meta.json; do [ -f "$m" ] || continue
  f="$(basename "$m" .meta.json).jsonl"
  id=$(sed -n 's/.*"toolUseId" *: *"\([^"]*\)".*/\1/p' "$m" | head -n 1)
  fin=$(grep -c '"finished" *: *true' "$m")
  n=0; t=""
  if [ -f "$f" ]; then n=$(grep -a -c -E '"type":"(user|assistant)"' "$f"); t=$(grep -a -o '"type":"tool_use","id":"[^"]*","name":"[^"]*"' "$f" | tail -n 1 | sed 's/.*"name":"//; s/"$//'); fi
  printf '%s\t%s\t%s\t%s\n' "$id" "$fin" "$n" "$t"
done`;

function snapshot(m: ChatMessage): ChatMessage {
  return { ...m, blocks: m.blocks.map((b) => (b.kind === "tool" ? { ...b, result: b.result && { ...b.result }, subagent: b.subagent && { ...b.subagent } } : b)) };
}

/** A title without the spinner agents animate in front of it (it changes several times a second). */
const steadyTitle = (title: string | null | undefined) => (title ?? "").replace(/^[^\p{L}\p{N}]+/u, "");
/** What changes in a terminal when its agent writes to its transcript. */
const signature = (t: HcTerminal | undefined) => (t ? [t.status?.state, t.status_ms, t.turn, t.foreground?.pid, steadyTitle(t.title)].join("|") : "");
/** The part of it that changes what the screen is read for. */
const statusSig = (t: HcTerminal | undefined) => (t ? [t.status?.state, t.turn, t.foreground?.pid].join("|") : "");

/** A failed exec: hc answered but the command did not run as asked (machine trouble). Retried. */
class ReadFailed extends Error {}

/**
 * One agent's chat. A session keeps one per agent (preloaded, shared by every view of it): it reads
 * fast while someone is subscribed (a long-poll on the transcript, the screen every second while the
 * agent works or waits), slowly otherwise, and is disposed when the terminal goes away.
 */
export class AgentChat implements ChatFeed {
  messages: ChatMessage[] = [];
  available = false;
  loading = true;
  prompt: ChatPrompt | null = null;
  /** look at the screen until then even when idle (set by an answer) */
  private screenUntil = 0;
  activity: ChatActivity | null = null;
  meta: ChatMeta | null = null;
  todos: TodoItem[] | null = null;
  partial: string | null = null;
  /** why the transcript can't be read right now (it keeps retrying); null = fine */
  readError: string | null = null;
  /** `messages` has all that was in the transcript at this time (ms): when the last read that worked began */
  freshAt = 0;
  /** true while older messages are still being read in the background after the first paint */
  backfilling = false;
  /** while watched: what is typed in the agent's input box (live screen), null = unknown */
  typed: string | null = null;
  /** while watched: the box's text as drawn, images and folded pastes included (screen.ts inputBoxHeld) */
  held: string | null = null;

  private listeners = new Set<() => void>();
  /** views on screen now (watch(true)); render subscribers do not count */
  private watchers = 0;
  /** the live screen while watched and working / blocked (null: none, or screen reads instead) */
  private stream: ScreenStream | null = null;
  private streamOpening = false;
  /** no live screen before this time (a failed attach); Infinity = it cannot run here */
  private streamRetryAt = 0;
  private cache = new Map<string, ChatMessage>();
  private transcript: Transcript | null = null;
  private metaVersion = -1;
  /** showing messages saved on the phone until the transcript is read */
  private seeded = false;
  /** the copy from the phone, until the first look at the machine says whether it is still this conversation */
  private copy: { state: ChatCopy; transcript: Transcript } | null = null;
  private dirty = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** when something last happened here (a hub event of this terminal, a message sent) */
  private stirredAt = 0;
  private screenSig = "";
  private found: Found | null = null;
  private pids = "";
  /** bytes [low, end) of the file are parsed; both are line starts */
  private low = 0;
  private end = 0;
  /** read before `low`, not parsed yet (its first line may have begun earlier) */
  private head: Uint8Array = new Uint8Array(0);
  /** read from `end`, an unfinished line; `next` = where the next read starts */
  private tail: Uint8Array = new Uint8Array(0);
  private next = 0;
  /** inside a line longer than MAX_LINE: dropped */
  private skipHead = false;
  private skipTail = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private screenTimer: ReturnType<typeof setTimeout> | null = null;
  private busy = false;
  private screenBusy = false;
  private closed = false;
  private polls = 0;
  private failures = 0;
  private subagentsAt = 0;
  /** reading fast after a slash command, until this time (ms) or until the session changed */
  private burstUntil = 0;
  /** when that command was sent (s epoch, Codex: files newer than it) */
  private burstSince = 0;
  /** Codex: the file picked after a /new, kept until a newer one appears */
  private pin = "";
  /** the terminal's signature at the last read, and when that was */
  private readSig = "";
  private readAt = 0;
  /** bumped on every start-over, so late answers of the old file are dropped */
  private gen = 0;
  private earlier: Promise<boolean> | null = null;
  /** ticks run one at a time (they move `next` / `end`, or start over) */
  private queue: Promise<unknown> = Promise.resolve();
  /** reading back runs one at a time (backfill and loadEarlier move `low` / `head`) */
  private backQueue: Promise<unknown> = Promise.resolve();
  private backBusy = 0;

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private back<T>(fn: () => Promise<T>): Promise<T> {
    this.backBusy++;
    const run = this.backQueue.then(fn, fn).finally(() => this.backBusy--);
    this.backQueue = run.catch(() => {});
    return run;
  }

  constructor(
    readonly address: string,
    private deps: ChatDeps,
    /** messages saved on the phone (snapshot): shown at once, replaced by the transcript's */
    seed?: ChatMessage[],
  ) {
    const state = deps.store?.load(address) ?? null;
    const transcript = state && state.v === CHAT_COPY_VERSION && typeof state.path === "string" && state.end >= state.low && state.low >= 0 ? Transcript.restore(state.transcript) : null;
    if (state && transcript) {
      // the copy on the phone: on screen now, continued from its offset once the machine answers
      this.copy = { state, transcript };
      this.seeded = true;
      this.messages = transcript.messages.map(snapshot);
      for (const m of this.messages) this.cache.set(m.id, m);
      this.meta = transcript.meta && { ...transcript.meta };
      this.todos = transcript.todos && transcript.todos.map((x) => ({ ...x }));
      this.available = true;
      this.loading = false;
    } else if (seed?.length) {
      this.seeded = true;
      this.messages = seed;
      this.available = true;
      this.loading = false;
    }
    this.schedule(0);
  }

  /** someone is looking at this chat right now: read fast, keep paged-back history */
  get watched() {
    return this.watchers > 0 && !this.closed;
  }

  /** true while the screen is followed live (terminal.attach) instead of read */
  get streaming() {
    return !!this.stream && !this.stream.ended;
  }

  /** the transcript file shown now (followed, or the copy's until the machine answers); null = none known */
  get file(): string | null {
    return this.found?.path ?? this.copy?.state.path ?? null;
  }

  /** the agent's Claude config folder (the one above projects/<folder>/ of its transcript), null when not known */
  get claudeConfig(): string | null {
    return configOf(this.claudeFile);
  }

  /** the Claude Code transcript followed now (its folder holds the agent's other sessions) */
  get claudeFile(): string | null {
    return this.found?.format === "claude" ? this.found.path : null;
  }

  get disposed() {
    return this.closed;
  }

  /** Change notifications only: subscribing does not make the feed read faster (watch() does). */
  subscribe(cb: () => void) {
    this.listeners.add(cb);
    // one exception: a blocked agent whose question is not read yet (a notification's answer waits for it)
    if (!this.prompt && this.status() === "blocked") this.poke();
    return () => {
      this.listeners.delete(cb);
    };
  }

  /**
   * A view is on screen (the chat shown, its screen focused, the app in the foreground): read fast until
   * the returned function is called. Catches up at once (a long-poll, the screen).
   */
  watch(): () => void {
    if (this.closed) return () => {};
    this.watchers++;
    if (this.watchers === 1) {
      this.poke();
      this.screenSoon(0);
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.watchers--;
      if (!this.watchers) this.unwatched();
    };
  }

  /** Nobody looks any more: no screen reads, no live screen, back to the newest messages. */
  private unwatched() {
    if (this.screenTimer) clearTimeout(this.screenTimer);
    this.screenTimer = null;
    this.closeStream();
    const was = this.activity || this.partial || this.typed !== null;
    this.activity = null;
    this.partial = null;
    this.typed = null;
    this.held = null;
    if (was) this.emit();
    this.trim();
  }

  /** Stops reading for good (the session calls it when the terminal is gone). */
  close() {
    this.flush();
    this.closed = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.timer) clearTimeout(this.timer);
    if (this.screenTimer) clearTimeout(this.screenTimer);
    this.timer = this.screenTimer = null;
    this.closeStream();
    this.watchers = 0;
    this.listeners.clear();
  }

  /** Look now instead of at the next tick. */
  poke() {
    if (!this.closed && !this.busy) this.schedule(0);
  }

  /**
   * Something happened in this terminal: the hub sent an event for it (status, turn, title), or a
   * message / keys just went to it. A watched feed reads now and stays on the transcript for a while.
   */
  stir() {
    if (this.closed) return;
    const was = this.lively();
    this.stirredAt = Date.now();
    // already lively: its reads are running (a long-poll returns the moment the file grows)
    if (this.watched && !was) this.poke();
  }

  /** Something is going on here: the agent works or waits, or the terminal stirred a moment ago. */
  private lively(st = this.status()): boolean {
    return st === "working" || st === "blocked" || this.bursting || Date.now() - this.stirredAt < STIR_MS;
  }

  private status() {
    const t = this.deps.terminal(this.address);
    return t ? statusOf(t) : undefined;
  }

  /** Writes the copy on the phone now if it changed (the app goes to the background, the feed closes). */
  flush() {
    const store = this.deps.store;
    if (!this.dirty || !store || !this.transcript || !this.found || this.loading || this.closed) return;
    this.dirty = false;
    const tr = this.transcript;
    try {
      store.save(this.address, {
        v: CHAT_COPY_VERSION,
        savedAt: Date.now(),
        path: this.found.path,
        low: tr.startOf(COPY_MESSAGES) ?? this.low,
        end: this.end,
        skipHead: tr.startOf(COPY_MESSAGES) === null && this.skipHead,
        skipTail: this.skipTail,
        transcript: tr.dump(COPY_MESSAGES),
      });
    } catch {}
  }

  private saveSoon() {
    if (!this.deps.store) return;
    this.dirty = true;
    if (this.saveTimer || this.closed) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, SAVE_AFTER_MS);
  }

  /**
   * A slash command was just sent (/clear, /new, /resume, /compact...): the agent may switch to a
   * new session file. Read every 500 ms for 10 s, or until it did.
   */
  expectSwitch() {
    if (this.closed) return;
    this.burstUntil = Date.now() + BURST_FOR_MS;
    if (!this.burstSince) this.burstSince = Math.floor(Date.now() / 1000) - 1;
    this.poke();
    this.screenSoon(0);
  }

  private get bursting() {
    if (this.burstUntil && Date.now() >= this.burstUntil) {
      this.burstUntil = 0;
      this.burstSince = 0;
    }
    return this.burstUntil > 0;
  }

  /** A world update: read soon when this agent's terminal changed (cheap when it did not). */
  onWorld() {
    if (this.closed) return;
    const t = this.deps.terminal(this.address);
    // the screen is read again when the agent's state changed, not on every refresh
    const now = statusSig(t);
    if (now !== this.screenSig) {
      this.screenSig = now;
      if (this.watched) this.screenSoon(0);
    } else if (t && !this.stream && !this.screenTimer && this.followsInput(t)) this.screenSoon(0); // a new link: followed again
    // hc that does not send RESIZE itself: the size the world sees
    if (this.stream && !this.stream.notifies && t?.cols && t.rows) this.stream.resize(t.cols, t.rows);
    if (this.busy) return;
    if (signature(t) !== this.readSig) this.schedule(this.watched ? 0 : 300);
  }

  async loadEarlier(): Promise<boolean> {
    if (this.earlier) return this.earlier;
    this.earlier = this.back(async () => {
      const hc = this.deps.hc();
      // not read from the machine yet (offline, showing the copy): there may be more once it is
      if (!hc || !this.found || !this.transcript) return this.seeded || this.low > 0;
      const gen = this.gen;
      try {
        await this.readBack(hc, this.transcript.messages.length + PAGE_MESSAGES, MAX_PAGE_READ, gen, { urgent: this.watched, publish: true });
      } catch {}
      if (gen === this.gen) this.emit();
      return this.low > 0;
    }).finally(() => (this.earlier = null));
    return this.earlier;
  }

  /**
   * Picks option `index` of the prompt shown (items 24 + 19): the screen is read again first and the
   * keys come from the menu as it is now. With `text`: the "tell it what to do instead" option is
   * picked (when a menu is open), then the text is sent.
   */
  async choose(index: number | null, text?: string): Promise<void> {
    const hc = this.deps.hc();
    if (!hc?.alive) throw new Error("not connected");
    const seen = this.prompt;
    const t = this.deps.terminal(this.address);
    const screen = (await unsent(hc.call<{ text: string }>("terminal.read", { terminal: this.address, lines: 0 }))).text ?? "";
    const now0 = screenPrompt(screen, statusOf(t ?? ({} as HcTerminal)) === "blocked", t?.status?.msg, false);
    const now = now0 ? enrichPrompt(now0, this.transcript?.pendingTool() ?? null) : null;
    let keys: string[] | null = null;
    if (index !== null) {
      if (!seen) throw new Error("no question is open");
      keys = keysOnScreen(seen, index, now);
      if (!keys) throw new Error("the question changed: look again");
    } else if (text !== undefined && now) keys = now.tellInsteadKeys ?? null;
    if (keys?.length) await unsent(hc.call("terminal.keys", { terminal: this.address, keys }, { timeoutMs: 30_000 }));
    if (text !== undefined && text.trim()) {
      if (keys?.length) await new Promise((r) => setTimeout(r, 400));
      await hc.call("terminal.send", { terminal: this.address, text }, SUBMIT);
    }
    this.prompt = null;
    this.emit();
    // an idle agent's screens (/login: link -> code -> "Login successful") come one after the other: keep looking
    if (statusOf(t ?? ({} as HcTerminal)) !== "blocked") this.screenUntil = Date.now() + SCREEN_AFTER_ANSWER_MS;
    this.stirredAt = Date.now();
    this.poke();
    this.screenSoon(300);
  }

  private machine() {
    return machineOf(this.address);
  }

  /** hc calls of this feed: through the session's limiter (urgent = a watched feed first), or direct. */
  private async exec(hc: HcClient, argv: string[], timeout = 20, urgent: boolean | "direct" = this.watched): Promise<{ code: number | null; out: Uint8Array; err: string }> {
    const call = () => hc.call("machine.exec", { argv, ...on(this.machine()), timeout }, { timeoutMs: (timeout + 10) * 1000 });
    const r = this.deps.limiter && urgent !== "direct" ? await this.deps.limiter.run(call, urgent) : await call();
    return { code: r.code ?? null, out: base64Decode(r.stdout ?? ""), err: b64text(r.stderr) };
  }

  /** Unwatched: drop all but the newest KEEP_MESSAGES (reading back starts again from there). */
  private trim() {
    // never under a running backfill / loadEarlier: they hold `low` across a read
    if (this.watched || !this.transcript || this.backBusy) return;
    const at = this.transcript.trimTo(KEEP_MESSAGES);
    if (at === null) return;
    this.low = at;
    this.head = new Uint8Array(0);
    this.skipHead = false;
    this.emit();
  }

  private emit() {
    if (this.transcript) {
      const changed = this.transcript.takeChanged();
      if (changed.size || this.transcript.messages.length !== this.messages.length || this.transcript.metaVersion !== this.metaVersion) this.saveSoon();
      const live = new Set<string>();
      const next = this.transcript.messages.map((m) => {
        live.add(m.id);
        const old = this.cache.get(m.id);
        if (old && !changed.has(m.id)) return old;
        const s = snapshot(m);
        this.cache.set(m.id, s);
        return s;
      });
      if (this.cache.size > next.length) for (const id of this.cache.keys()) if (!live.has(id)) this.cache.delete(id);
      this.messages = next;
      if (this.transcript.metaVersion !== this.metaVersion) {
        this.metaVersion = this.transcript.metaVersion;
        this.meta = this.transcript.meta && { ...this.transcript.meta };
        this.todos = this.transcript.todos && this.transcript.todos.map((x) => ({ ...x }));
      }
      // a preview already in the transcript is no preview
      if (this.partial && this.answered(this.partial)) this.partial = null;
    } else if (!this.seeded) {
      this.messages = [];
      this.cache.clear();
      this.meta = null;
      this.todos = null;
    }
    for (const cb of this.listeners) cb();
  }

  private setReadError(e: string | null) {
    if (e === this.readError) return;
    this.readError = e;
    this.emit();
  }

  private schedule(ms: number) {
    if (this.closed) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.tick(), ms);
  }

  private interval(st: ReturnType<typeof statusOf> | undefined): number {
    if (this.bursting) return BURST_MS;
    if (this.watched) return st === "working" || st === "blocked" ? WATCHED_FAST_MS : this.lively(st) || this.loading ? WATCHED_MS : WATCHED_QUIET_MS;
    return st === "working" ? BG_WORKING_MS : st === "blocked" ? BG_BLOCKED_MS : BG_IDLE_MS;
  }

  /**
   * A watched feed whose agent is lively long-polls its transcript (one exec waits for new bytes).
   * A quiet one reads once and then waits for an event; unwatched ones read on a timer.
   */
  private longPoll(): number {
    if (!this.watched || this.loading || !this.found || this.bursting || !this.lively()) return 0;
    return this.found.format === "claude" ? LONG_POLL_S : LONG_POLL_CODEX_S;
  }

  private async tick() {
    this.timer = null;
    if (this.closed || this.busy) return;
    const t = this.deps.terminal(this.address);
    const st = t ? statusOf(t) : undefined;
    const sig = signature(t);
    // an unwatched quiet agent whose terminal did not change has written nothing new
    const quiet = !this.bursting && !this.watched && st !== "working" && st !== "blocked" && !this.loading && sig === this.readSig && Date.now() - this.readAt < BG_SAFETY_MS;
    if (quiet) return this.schedule(this.interval(st));
    this.busy = true;
    let done = false;
    let waited = false;
    const began = Date.now();
    try {
      const hc = this.deps.hc();
      if (!hc?.alive) {
        // showing the copy from the phone while the host connects is no error
        if (!this.loading && !this.seeded) this.setReadError("Not connected, retrying");
      } else if (t) {
        waited = this.longPoll() > 0;
        await this.serial(async () => {
          await this.follow(hc, t);
          // unwatched: a blocked agent's question (watched feeds read the screen on their own timer)
          if (!this.watched) await this.checkScreen(hc, t, st);
          if (this.watched) await this.checkSubagents(hc);
        });
        this.readSig = sig;
        this.readAt = Date.now();
        this.freshAt = began;
        done = true;
        this.failures = 0;
        this.setReadError(null);
      }
    } catch (e: any) {
      // kept as it is (item 6): a failed read is tried again
      this.failures++;
      if (!this.loading) this.setReadError(`Can't read the transcript, retrying (${String(e?.message ?? e).slice(0, 80)})`);
    } finally {
      this.busy = false;
      // the first answer (or three failed tries) ends `loading`
      if (this.loading && (done || this.failures >= 3)) {
        this.loading = false;
        if (!done) this.readError = "Can't read the transcript, retrying";
        this.emit();
      }
      if (!this.watched) this.trim();
      // stirred while this read was on its way: look again at once
      const stirred = this.watched && this.stirredAt >= began;
      const again = this.failures ? Math.min(30_000, 1_000 * 2 ** Math.min(this.failures, 5)) : waited || stirred ? 0 : this.interval(st);
      this.schedule(again);
    }
  }

  private async follow(hc: HcClient, t: HcTerminal) {
    const pids = [t.foreground?.pid, t.pid].filter((p): p is number => typeof p === "number" && p > 0);
    const pidKey = pids.join(",");
    if (!this.found || pidKey !== this.pids || ++this.polls % RESOLVE_EVERY === 0) {
      this.pids = pidKey;
      const found = await this.locate(hc, t, pids);
      if (!found) {
        // gone for sure (exit 3: no session / no transcript): only then the chat goes
        this.copy = null;
        this.deps.store?.remove(this.address);
        if (this.available || this.transcript) {
          this.reset(null);
          this.emit();
        }
        if (this.loading) {
          this.loading = false;
          this.emit();
        }
        // no transcript (first start, or a fresh Claude Code in the same pane): its sign-in screens are looked at
        if (this.setup(t)) this.screenSoon(0);
        return;
      }
      if (!this.found || found.path !== this.found.path || found.size < this.next) {
        const copy = this.copy;
        this.copy = null;
        if (!copy || copy.state.path !== found.path || found.size < copy.state.end) {
          const gen = this.reset(found);
          await this.loadTail(hc, gen);
          return;
        }
        // the same conversation as the copy on the phone: go on from where it stopped
        this.resume(found, copy);
        this.backfill(hc, this.gen);
      }
    }
    if (this.found?.format === "codex" && this.bursting) {
      const f = await this.exec(hc, ["sh", "-c", CODEX_SINCE, "sh", t.foreground?.cwd ?? t.cwd, String(this.burstSince)]);
      const now = f.code === 0 ? foundOf("codex", f.out) : null;
      if (now && now.path !== this.found.path) return this.switchTo(hc, now);
    }
    const r = await this.readNew(hc, this.gen, pids, t.foreground?.cwd ?? t.cwd);
    // Codex started a new session in this folder (/clear, /new, typed in the terminal too): follow its file
    if (typeof r === "string" && this.found?.format === "codex") return this.switchTo(hc, { format: "codex", path: r, size: 0 });
    if (typeof r === "string") {
      // Claude started a new session in this terminal (/clear, /resume...): follow it now
      const dir = this.found!.path.slice(0, this.found!.path.lastIndexOf("/") + 1);
      const f = await this.exec(hc, ["sh", "-c", CLAUDE_FIND, "sh", t.labels?.["claude.config_dir"] ?? "", ...pids.map(String)]);
      const now = (f.code === 0 || f.code === 4 ? foundOf("claude", f.out) : null) ?? { format: "claude" as const, path: `${dir}${r}.jsonl`, size: 0 };
      return this.switchTo(hc, now);
    }
    if (r) this.emit();
  }

  /** Another file for this terminal: start over on it (empty right after a /clear). `loading` stays as is. */
  private async switchTo(hc: HcClient, found: Found) {
    this.burstUntil = 0;
    this.burstSince = 0;
    if (found.format === "codex") this.pin = found.path;
    this.prompt = null;
    this.partial = null;
    const gen = this.reset(found);
    this.emit();
    await this.loadTail(hc, gen);
  }

  /** Takes the copy from the phone as the transcript read so far: what is on screen stays as it is. */
  private resume(found: Found, copy: { state: ChatCopy; transcript: Transcript }) {
    const shown = this.messages;
    this.reset(found);
    this.transcript = copy.transcript;
    this.metaVersion = copy.transcript.metaVersion;
    for (const m of shown) this.cache.set(m.id, m);
    this.low = copy.state.low;
    this.end = this.next = copy.state.end;
    this.skipHead = !!copy.state.skipHead;
    this.skipTail = !!copy.state.skipTail;
    this.loading = false;
  }

  private reset(found: Found | null): number {
    this.gen++;
    this.seeded = false;
    this.found = found;
    this.transcript = found ? new Transcript(found.format) : null;
    this.metaVersion = -1;
    this.available = !!found;
    this.cache.clear();
    this.low = this.end = this.next = 0;
    this.head = new Uint8Array(0);
    this.tail = new Uint8Array(0);
    this.skipHead = this.skipTail = false;
    this.backfilling = false;
    return this.gen;
  }

  /**
   * Where this terminal's transcript is; null only when it is known not to be there (exit 3).
   * Any other failure throws: the chat is kept and the read retried (item 6).
   */
  private async locate(hc: HcClient, t: HcTerminal, pids: number[]): Promise<Found | null> {
    const prog = programOf(t)?.key;
    let f: { code: number | null; out: Uint8Array; err: string };
    let format: Found["format"];
    if (prog === "claude") {
      if (!pids.length) return null;
      format = "claude";
      f = await this.exec(hc, ["sh", "-c", CLAUDE_FIND, "sh", t.labels?.["claude.config_dir"] ?? "", ...pids.map(String)]);
    } else if (prog === "codex") {
      format = "codex";
      f = await this.exec(hc, ["sh", "-c", CODEX_FIND, "sh", t.foreground?.cwd ?? t.cwd, this.pin, ...pids.map(String)]);
    } else return null;
    if (f.code === 3) return null;
    // 4: the session's file is not written yet (a fresh agent, right after /clear): an empty chat
    if (f.code === 0 || f.code === 4) {
      const found = foundOf(format, f.out);
      if (found) return { ...found, size: Math.max(0, found.size) };
    }
    throw new ReadFailed(f.err.trim().split("\n").pop() || `exit ${f.code}`);
  }

  private async readRange(hc: HcClient, from: number, length: number, urgent = this.watched): Promise<Uint8Array> {
    const r = await this.exec(hc, ["sh", "-c", READ_RANGE, "sh", this.found!.path, String(from + 1), String(length)], 60, urgent);
    if (r.code !== 0) throw new ReadFailed(r.err || "read failed");
    return r.out;
  }

  /**
   * First paint, fast whatever the file's size: its last 48 KB split into whole lines (parsed) and an
   * unfinished last line (kept for readNew), extended backwards until it holds 2 messages. Published
   * at once (loading off); older messages then come in the background (backfill).
   */
  private async loadTail(hc: HcClient, gen: number) {
    const size = this.found!.size;
    this.low = this.end = this.next = size;
    if (size > 0) {
      const s = Math.max(0, size - FIRST_TAIL);
      const bytes = await this.readRange(hc, s, size - s);
      if (gen !== this.gen) return;
      const li = bytes.lastIndexOf(0x0a);
      if (li >= 0) {
        this.end = this.low = s + li + 1;
        this.tail = bytes.slice(li + 1);
        this.head = bytes.slice(0, li + 1);
      } else if (s === 0) {
        this.end = this.low = 0;
        this.tail = bytes.slice();
      } else {
        // the end is one long line still being written: followed from its end, dropped backwards
        this.skipTail = true;
        this.low = s;
        this.skipHead = true;
      }
      await this.readBack(hc, FIRST_MIN_MESSAGES, MAX_FIRST_READ, gen, { urgent: true });
      if (gen !== this.gen) return;
    }
    this.loading = false;
    this.emit();
    this.backfill(hc, gen);
  }

  /** Older messages in the background, in growing pieces, published after each; low priority. */
  private backfill(hc: HcClient, gen: number) {
    if (this.low === 0 || this.transcript!.messages.length >= FIRST_MESSAGES) return;
    this.backfilling = true;
    this.emit();
    this.back(async () => {
      if (gen !== this.gen || this.closed) return;
      await this.readBack(hc, FIRST_MESSAGES, MAX_BACKFILL_READ, gen, { urgent: false, publish: true, grow: true });
    })
      .catch(() => {})
      .finally(() => {
        if (gen !== this.gen || !this.backfilling) return;
        this.backfilling = false;
        this.emit();
        this.trim(); // unwatched: back to the newest KEEP_MESSAGES
      });
  }

  /**
   * Parses older lines: `head` holds bytes [low - head.length, low) not parsed yet (low is a line
   * start; head may begin mid-line). Reads pieces before it until `want` messages, the start of the
   * file, or `budget` bytes read. A line longer than MAX_LINE is dropped.
   */
  private async readBack(
    hc: HcClient,
    want: number,
    budget: number,
    gen: number,
    opts: { urgent?: boolean; publish?: boolean; grow?: boolean } = {},
  ) {
    let read = 0;
    let piece = opts.grow ? BACKFILL_FIRST_PIECE : CHUNK;
    for (;;) {
      if (gen !== this.gen || this.closed) return;
      if (this.skipHead) {
        // a dropped line ends at `low`: it began after the last newline before it
        const hs = this.low - this.head.length;
        const li = this.head.lastIndexOf(0x0a);
        if (li >= 0 || hs === 0) {
          this.low = hs + li + 1;
          this.head = this.head.slice(0, li + 1);
          this.skipHead = false;
        } else {
          this.low = hs;
          this.head = new Uint8Array(0);
        }
      }
      const headStart = this.low - this.head.length;
      const f = headStart === 0 ? -1 : this.head.indexOf(0x0a);
      if (!this.skipHead && (headStart === 0 || f >= 0)) {
        const cut = f + 1; // 0 at the start of the file
        if (cut < this.head.length) {
          this.transcript!.prepend(parseLines(this.head.subarray(cut), headStart + cut).entries);
          if (opts.publish) this.emit();
        }
        this.low = headStart + cut;
        this.head = this.head.slice(0, cut);
      }
      if (this.head.length > MAX_LINE) {
        this.skipHead = true; // the line before `low` is too long to show: drop it
        this.low -= this.head.length;
        this.head = new Uint8Array(0);
      }
      const start = this.low - this.head.length;
      if (start === 0 && !this.head.length) {
        this.low = 0;
        return;
      }
      if (this.transcript!.messages.length >= want || read >= budget) return;
      const s = Math.max(0, start - piece);
      const bytes = await this.readRange(hc, s, start - s, opts.urgent ?? this.watched);
      if (gen !== this.gen) return;
      if (!bytes.length) return;
      read += bytes.length;
      if (opts.grow) piece = Math.min(piece * 2, BACKFILL_MAX_PIECE);
      this.head = this.head.length ? concat([bytes, this.head]) : bytes;
    }
  }

  /**
   * New bytes since `next`. True when something was parsed; a string = Claude's sessionId for this
   * pid is no longer the one of this file (the new id).
   */
  private async readNew(hc: HcClient, gen: number, pids: number[], cwd: string): Promise<boolean | string> {
    let any = false;
    const claude = this.found!.format === "claude";
    const sid = claude ? this.found!.path.slice(this.found!.path.lastIndexOf("/") + 1).replace(/\.jsonl$/, "") : "";
    for (let round = 0; round < 8; round++) {
      // the first round may long-poll (a watched feed): it waits on the machine, outside the limiter
      const wait = round === 0 ? this.longPoll() : 0;
      // Codex: the folder, to notice a newer rollout file of it (its /clear)
      const want = claude ? sid : cwd ? `codex:${cwd}` : "";
      const args = [this.found!.path, String(this.next + 1), String(CHUNK * 4), String(wait), want, ...(claude ? pids.map(String) : [])];
      const r = await this.exec(hc, ["sh", "-c", READ_NEW, "sh", ...args], wait + 30, wait ? "direct" : this.watched);
      if (gen !== this.gen) return false;
      if (r.code !== 0) throw new ReadFailed(r.err.trim().split("\n").pop() || `exit ${r.code}`); // kept, retried
      const nl1 = r.out.indexOf(0x0a);
      const nowSid = utf8Decode(r.out.subarray(0, Math.max(0, nl1))).trim();
      if (claude && nowSid && nowSid !== sid) return nowSid;
      if (!claude && nowSid) return nowSid;
      const rest = r.out.subarray(nl1 + 1);
      const nl = rest.indexOf(0x0a);
      const size = Number(utf8Decode(rest.subarray(0, nl < 0 ? rest.length : nl)).trim());
      if (size === -1) return any; // not written yet (a new session's file appears with its first line)
      if (Number.isFinite(size) && size < this.next) {
        this.found = null; // rewritten: start over next tick
        return any;
      }
      let bytes = nl < 0 ? new Uint8Array(0) : rest.subarray(nl + 1);
      if (!bytes.length) break;
      this.next += bytes.length;
      if (this.skipTail) {
        // inside a dropped line: everything up to its newline goes
        const f = bytes.indexOf(0x0a);
        if (f < 0) {
          this.end = this.next;
          continue;
        }
        this.skipTail = false;
        this.end = this.next - bytes.length + f + 1;
        bytes = bytes.subarray(f + 1);
      }
      const all = this.tail.length ? concat([this.tail, bytes]) : bytes;
      const { entries, consumed } = parseLines(all, this.end);
      if (entries.length) {
        this.transcript!.append(entries);
        any = true;
      }
      this.end += consumed;
      this.tail = all.slice(consumed);
      if (this.tail.length > MAX_LINE) {
        this.end += this.tail.length;
        this.tail = new Uint8Array(0);
        this.skipTail = true;
      }
      // that was all of it: no second call to find nothing
      if (Number.isFinite(size) && this.next >= size) break;
    }
    return any;
  }

  /**
   * The watched feed's screen loop: while the agent works or waits, the live screen (opened here, closed
   * when it stops), else (or until it is open) a read about every second; also while a picker is open.
   */
  private screenSoon(ms: number) {
    if (this.closed || !this.watched) return;
    if (this.screenTimer) clearTimeout(this.screenTimer);
    this.screenTimer = setTimeout(() => this.screenTick(), ms);
  }

  private async screenTick() {
    this.screenTimer = null;
    if (this.closed || !this.watched || this.screenBusy) return;
    const t = this.deps.terminal(this.address);
    const st = t ? statusOf(t) : undefined;
    const hc = this.deps.hc();
    const active = st === "working" || st === "blocked" || this.bursting || !!this.prompt || Date.now() < this.screenUntil;
    if (hc?.alive && t && (st === "working" || st === "blocked" || this.followsInput(t))) {
      // live: the stream hands on every change, nothing to read (a status change wakes this loop again: the screen
      // as it is now is looked at again for the new status, e.g. no activity line once idle)
      if (this.streaming) return this.applyScreen(this.stream!.text, t, st);
      this.openStream(hc, t);
    } else this.closeStream();
    if (hc?.alive && t) {
      this.screenBusy = true;
      try {
        await this.checkScreen(hc, t, st);
      } catch {
      } finally {
        this.screenBusy = false;
      }
    }
    // idle: nothing to look at until the status changes (onWorld wakes it), but a first run / sign-in
    if (active) this.screenSoon(SCREEN_MS);
    else if (t && this.setup(t)) this.screenSoon(SETUP_MS);
  }

  /** A watched Claude Code is followed live even when idle: what is typed in its box syncs with the chat's draft. */
  private followsInput(t: HcTerminal): boolean {
    return this.watched && programOf(t)?.key === "claude";
  }

  /** Claude Code with no transcript yet: it may be on its first-run / sign-in screens (idle, no prompt). */
  private setup(t: HcTerminal): boolean {
    return this.watched && !this.found && !this.loading && programOf(t)?.key === "claude";
  }

  /** Starts the live screen (once at a time); until it is open, and when it cannot be, the screen is read. */
  private openStream(hc: HcClient, t: HcTerminal) {
    if (this.stream || this.streamOpening || Date.now() < this.streamRetryAt) return;
    this.streamOpening = true;
    const wanted = () => {
      const now = this.deps.terminal(this.address);
      const st = now ? statusOf(now) : undefined;
      return !this.closed && this.watched && this.deps.hc() === hc && !!now && (st === "working" || st === "blocked" || this.followsInput(now));
    };
    let s: ScreenStream | null = null;
    ScreenStream.open(hc, this.address, { cols: t.cols, rows: t.rows }, (text) => {
      if (s && this.stream === s) this.onStreamScreen(text);
    })
      .then((opened) => {
        s = opened;
        if (!opened) {
          this.streamRetryAt = Infinity; // the module will not run here: screen reads for good
          return;
        }
        if (opened.ended || !wanted()) {
          opened.close();
          return;
        }
        this.stream = opened;
        opened.onEnd((why) => {
          if (this.stream !== opened) return;
          this.stream = null;
          // it ended on its own (terminal gone): screen reads, another try later; with its link: at once on the next one
          if (why !== "closed" && hc.alive) this.streamRetryAt = Date.now() + STREAM_RETRY_MS;
          this.screenSoon(0);
        });
        if (opened.text) this.onStreamScreen(opened.text);
      })
      .catch(() => {
        // refused (an older core, the terminal finished): screen reads, another try later
        this.streamRetryAt = Date.now() + STREAM_RETRY_MS;
      })
      .finally(() => {
        this.streamOpening = false;
      });
  }

  private closeStream() {
    const s = this.stream;
    this.stream = null;
    s?.close();
    this.held = null;
    if (s && this.typed !== null) {
      this.typed = null;
      this.emit();
    }
  }

  /** The live screen changed (at most every 150 ms). */
  private onStreamScreen(text: string) {
    const t = this.deps.terminal(this.address);
    const st = t ? statusOf(t) : undefined;
    if (this.closed || !this.watched || !t || (st !== "working" && st !== "blocked" && !this.followsInput(t))) return;
    this.applyScreen(text, t, st);
  }

  /**
   * One screen read serves all: the question of a blocked agent (watched or not), and for a watched
   * working agent its live status line and the answer being written. No read otherwise (item 5).
   */
  private async checkScreen(hc: HcClient, t: HcTerminal, st: string | undefined) {
    const blocked = st === "blocked";
    const working = st === "working" && this.watched;
    // Claude Code's own /resume picker leaves the agent idle: look while watched after a slash
    // command, and for as long as a picker is shown
    const picker = !blocked && !working && this.pickerWanted(t);
    let text: string | null = null;
    if (blocked || working || picker) {
      const read = () => hc.call<{ text: string }>("terminal.read", { terminal: this.address, lines: 0 });
      const r = this.deps.limiter ? await this.deps.limiter.run(read, this.watched) : await read();
      text = r.text ?? "";
      // the live screen took over while this read was on its way
      if (this.streaming) return;
    }
    this.applyScreen(text, t, st);
  }

  /** An idle agent's screen is looked at for a picker (/resume) or a sign-in screen only now. */
  private pickerWanted(t: HcTerminal): boolean {
    return this.watched && (this.bursting || !!this.prompt || this.setup(t) || Date.now() < this.screenUntil);
  }

  /** What the screen says (null: not looked at): the question, the activity line, the answer being written. */
  private applyScreen(text: string | null, t: HcTerminal, st: string | undefined) {
    const blocked = st === "blocked";
    const working = st === "working" && this.watched;
    let prompt: ChatPrompt | null = null;
    let activity: ChatActivity | null = null;
    let partial: string | null = null;
    if (text !== null) {
      if (blocked) {
        prompt = enrichPrompt(screenPrompt(text, true, t.status?.msg, true)!, this.transcript?.pendingTool() ?? null);
      } else if (working) {
        activity = parseActivity(text);
        partial = parsePartial(text);
        if (partial && this.answered(partial)) partial = null;
      } else if (this.pickerWanted(t)) prompt = screenPrompt(text, false);
    }
    // the input box, from the live screen only (its dim placeholder cannot be told apart in a plain read)
    const typed = this.streaming ? (this.stream!.input ?? null) : null;
    const changed =
      JSON.stringify(prompt) !== JSON.stringify(this.prompt) ||
      JSON.stringify(activity) !== JSON.stringify(this.activity) ||
      partial !== this.partial ||
      typed !== this.typed;
    this.prompt = prompt;
    this.activity = activity;
    this.partial = partial;
    this.typed = typed;
    this.held = this.streaming ? (this.stream!.boxDrawn ?? null) : null;
    if (changed) this.emit();
  }

  /** The screen's preview is the end of the last assistant text already in the transcript. */
  private answered(partial: string): boolean {
    const msgs = this.transcript?.messages ?? [];
    for (let i = msgs.length - 1; i >= Math.max(0, msgs.length - 3); i--) {
      const m = msgs[i]!;
      if (m.role !== "assistant") continue;
      const texts = m.blocks.filter((b) => b.kind === "text").map((b) => (b as { text: string }).text);
      const last = texts[texts.length - 1];
      if (!last) continue;
      const a = squash(last);
      const b = squash(partial).replace(/[*_`#>]/g, "");
      return a.replace(/[*_`#>]/g, "").includes(b.slice(0, Math.min(b.length, 200)));
    }
    return false;
  }

  /** Subagent progress of open Task / Agent calls, every few seconds while watched (item 29). */
  private async checkSubagents(hc: HcClient) {
    const tr = this.transcript;
    if (!tr || this.found?.format !== "claude" || !tr.openSubagents().length || Date.now() - this.subagentsAt < SUBAGENTS_MS) return;
    this.subagentsAt = Date.now();
    const path = this.found.path;
    const dir = path.replace(/\.jsonl$/, "") + "/subagents";
    const r = await this.exec(hc, ["sh", "-c", SUBAGENTS, "sh", dir]);
    if (r.code !== 0 || tr !== this.transcript) return;
    applySubagents(tr, utf8Decode(r.out));
    this.emit();
  }
}

/** Parses SUBAGENTS output into the transcript's Task / Agent blocks. */
export function applySubagents(tr: Transcript, out: string) {
  for (const line of out.split("\n")) {
    const [id, fin, n, tool] = line.split("\t");
    if (!id) continue;
    tr.setSubagent(id, { messages: Number(n) || 0, ...(tool ? { lastTool: tool } : {}), done: Number(fin) > 0 });
  }
}

function foundOf(format: Found["format"], out: Uint8Array): Found | null {
  const [path, size] = utf8Decode(out).split("\n");
  const n = Number((size ?? "").trim());
  return path && Number.isFinite(n) ? { format, path, size: n } : null;
}

/**
 * What the screen asks. Blocked: the sign-in link, a menu, "Press Enter to continue", else (`fallback`) a
 * card with only Cancel. Not blocked: a /resume picker, or a first-run / sign-in screen.
 */
function screenPrompt(screen: string, blocked: boolean, msg?: string, fallback?: boolean): ChatPrompt | null {
  if (!blocked) return parseResumePicker(screen) ?? parseSetup(screen);
  const p = parsePrompt(screen, msg) ?? parseSelectMenu(screen, msg) ?? parseLogin(screen) ?? parseContinue(screen);
  return p ?? (fallback ? { question: msg?.trim() || "The agent is waiting", options: [{ label: "Cancel", keys: ["esc"] }] } : null);
}

/** <config>/projects/<folder>/<session>.jsonl -> <config> */
export function configOf(file: string | null | undefined): string | null {
  const m = file ? /^(.*)\/projects\/[^/]+\/[^/]+\.jsonl$/.exec(file) : null;
  return m ? m[1]! : null;
}
