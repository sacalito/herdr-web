// Copied verbatim from herdr-app src/core/screen.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// A live copy of an agent's screen (item 6 of the hardening plan): `terminal.attach` with `observe: true`
// (watch only: it never types and never resizes the terminal) and `resize_notifications: true`, the
// bytes fed into a headless xterm.js (@xterm/headless: pure JS, no DOM). The screen's text is handed
// on at most every 150 ms while it changes. A watched feed uses it instead of reading the screen
// (terminal.read) every second; when the module will not load or the attach fails, it returns null
// and the feed goes on reading.
import type { Terminal as XTerm } from "@xterm/headless";
import type { Channel, HcClient } from "./hc";
import { FOLDED, joinInputRows } from "./input";

/** screen text handed on at most this often while it changes */
export const SCREEN_THROTTLE_MS = 150;
/** a headless terminal larger than this is not made (a bogus size from a broken path) */
const MAX_CELLS = 1_000 * 400;

type XTermCtor = new (opts: { cols: number; rows: number; scrollback?: number; allowProposedApi?: boolean }) => XTerm;
let ctor: XTermCtor | null | undefined;

/**
 * @xterm/headless, loaded on first use. Its platform check reads navigator.userAgent / platform as strings,
 * which React Native's navigator does not have: they are lent for the load only. null = it will not run here.
 */
export function headless(): XTermCtor | null {
  if (ctor !== undefined) return ctor;
  const g = globalThis as unknown as { navigator?: Record<string, unknown> };
  const lent: string[] = [];
  let made = false;
  try {
    if (!g.navigator) {
      g.navigator = {};
      made = true;
    }
    for (const k of ["userAgent", "platform"])
      if (typeof g.navigator[k] !== "string") {
        try {
          Object.defineProperty(g.navigator, k, { value: "", configurable: true, writable: true });
          lent.push(k);
        } catch {}
      }
    // the file itself: the package's "module" field names a file the package does not ship
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("@xterm/headless/lib-headless/xterm-headless.js") as { Terminal?: XTermCtor };
    ctor = typeof mod?.Terminal === "function" ? mod.Terminal : null;
    if (ctor) new ctor({ cols: 10, rows: 2, scrollback: 0, allowProposedApi: true }).dispose();
  } catch {
    ctor = null;
  } finally {
    try {
      for (const k of lent) delete g.navigator![k];
      if (made) delete g.navigator;
    } catch {}
  }
  return ctor;
}

/** For tests: forget the loaded module (or pretend it will not load). */
export function setHeadless(c: XTermCtor | null | undefined) {
  ctor = c;
}

/** The visible screen of a headless terminal as text, one line per row, trailing blanks dropped (like terminal.read). */
export function screenText(term: XTerm): string {
  const b = term.buffer.active;
  const out: string[] = [];
  for (let y = 0; y < term.rows; y++) out.push((b.getLine(b.viewportY + y)?.translateToString(true) ?? "").replace(/\s+$/, ""));
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join("\n");
}

const RULE = /^\s*─{3,}/;
const PROMPT = /^\s*[❯>](?:[\s\u00a0]|$)/;

/**
 * What is typed in Claude Code's input box (src/core/input.ts), dim text (its placeholder, autocomplete ghost
 * text) left out; "" = empty. null = no box on screen (a question is open, another program), or its text cannot be
 * followed (a folded paste or an image in it).
 */
export function inputBox(term: XTerm): string | null {
  const text = inputBoxHeld(term);
  return text !== null && FOLDED.test(text) ? null : text;
}

/**
 * The box's text as drawn, folded pastes and images ("[Image #3] ...") included; null = no box on screen.
 * Not for syncing (inputBox): only to know the box must be emptied before something else is typed (2026-12-18: a
 * stopped message with a photo came back into the box, and Clear's "/clear" was typed after it and sent it again).
 */
export function inputBoxHeld(term: XTerm): string | null {
  const b = term.buffer.active;
  const row = (y: number) => (b.getLine(b.viewportY + y)?.translateToString(true) ?? "").replace(/\u00a0/g, " ");
  let start = -1;
  for (let y = term.rows - 1; y >= 1; y--)
    if (PROMPT.test(row(y)) && RULE.test(row(y - 1))) {
      start = y;
      break;
    }
  if (start < 0) return null;
  const cell = b.getNullCell();
  const rows: string[] = [];
  let closed = false;
  for (let y = start; y < term.rows; y++) {
    if (y > start && RULE.test(row(y))) {
      closed = true;
      break;
    }
    const line = b.getLine(b.viewportY + y);
    let s = "";
    for (let x = 0; line && x < term.cols; x++) {
      line.getCell(x, cell);
      if (cell.getWidth() === 0) continue;
      s += cell.isDim() ? " " : cell.getChars() || " ";
    }
    s = s.replace(/\u00a0/g, " ").replace(/\s+$/, "");
    rows.push(y === start ? s.replace(PROMPT, "").replace(/^ /, "") : s.replace(/^ {2}/, ""));
  }
  if (!closed) return null;
  return joinInputRows(rows, term.cols);
}

const sane = (cols: unknown, rows: unknown) => typeof cols === "number" && typeof rows === "number" && cols > 0 && rows > 0 && cols * rows <= MAX_CELLS;

/** One terminal's screen, followed live. */
export class ScreenStream {
  /** the screen as it is now (also before the first throttled call) */
  text = "";
  /** what is typed in the agent's input box now (inputBox), null = none / cannot be followed */
  input: string | null = null;
  /** the box's text as drawn, folded pastes and images included (inputBoxHeld), null = no box */
  boxDrawn: string | null = null;
  /** the stream ended (terminal gone, connection lost, closed here) */
  ended = false;
  private term: XTerm | null = null;
  private channel: Channel | null = null;
  /** bytes that came before the size was known */
  private held: Uint8Array[] | null = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastAt = 0;
  private endCbs: ((why: string) => void)[] = [];
  /** true when hc sends RESIZE before a repaint at another size (else the feed passes on the size it sees) */
  notifies = false;

  private constructor(
    private Term: XTermCtor,
    private onScreen: (text: string) => void,
  ) {}

  /**
   * Attaches as an observer. Resolves null when the module will not run here, or throws when hc refuses
   * (an old core without `observe`, the terminal finished): the caller falls back to terminal.read.
   */
  static async open(hc: HcClient, address: string, size: { cols?: number; rows?: number } | undefined, onScreen: (text: string) => void): Promise<ScreenStream | null> {
    const Term = headless();
    if (!Term) return null;
    const s = new ScreenStream(Term, onScreen);
    const cols = sane(size?.cols, size?.rows) ? size!.cols! : 120;
    const rows = sane(size?.cols, size?.rows) ? size!.rows! : 40;
    const { result, channel } = await hc.open<{ terminal?: { cols?: number; rows?: number }; resize_notifications?: boolean }>(
      "terminal.attach",
      { terminal: address, cols, rows, history: 0, observe: true, resize_notifications: true },
      {
        onData: (b) => s.data(b),
        onClose: (reason) => s.end(String(reason?.reason ?? "detached")),
        onResize: (c, r) => s.resize(c, r),
      },
    );
    s.channel = channel;
    s.notifies = result?.resize_notifications === true;
    if (s.ended) return s;
    const t = result?.terminal;
    const at = sane(t?.cols, t?.rows) ? { cols: t!.cols!, rows: t!.rows! } : { cols, rows };
    try {
      s.term = new Term({ cols: at.cols, rows: at.rows, scrollback: 0, allowProposedApi: true });
    } catch {
      channel.close();
      return null;
    }
    const held = s.held ?? [];
    s.held = null;
    for (const b of held) s.data(b);
    if (!held.length) s.changed();
    return s;
  }

  /** the terminal's size as drawn here */
  get size() {
    return { cols: this.term?.cols ?? 0, rows: this.term?.rows ?? 0 };
  }

  onEnd(cb: (why: string) => void) {
    if (this.ended) cb("ended");
    else this.endCbs.push(cb);
  }

  /** The terminal's size as the world sees it (used when hc does not send RESIZE itself). */
  resize(cols: number, rows: number) {
    if (this.ended || !sane(cols, rows)) return;
    if (!this.term) return;
    if (cols === this.term.cols && rows === this.term.rows) return;
    try {
      this.term.resize(cols, rows);
    } catch {}
    this.changed();
  }

  close() {
    this.end("closed");
  }

  private data(b: Uint8Array) {
    if (this.ended) return;
    if (this.held) {
      this.held.push(b);
      return;
    }
    try {
      this.term?.write(b, () => this.changed());
    } catch {}
  }

  /** Throttled: the text now, at most every SCREEN_THROTTLE_MS, always the latest at the end. */
  private changed() {
    if (this.ended || this.timer) return;
    const wait = Math.max(0, this.lastAt + SCREEN_THROTTLE_MS - Date.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.ended || !this.term) return;
      this.lastAt = Date.now();
      const text = screenText(this.term);
      const drawn = inputBoxHeld(this.term);
      // the box too: ghost text typed for real reads the same, only no longer dim
      if (text === this.text && drawn === this.boxDrawn) return;
      this.text = text;
      this.boxDrawn = drawn;
      this.input = this.boxDrawn !== null && FOLDED.test(this.boxDrawn) ? null : this.boxDrawn;
      this.onScreen(text);
    }, wait);
  }

  private end(why: string) {
    if (this.ended) return;
    this.ended = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.held = null;
    try {
      this.channel?.close();
    } catch {}
    try {
      this.term?.dispose();
    } catch {}
    this.term = null;
    const cbs = this.endCbs;
    this.endCbs = [];
    for (const cb of cbs) cb(why);
  }
}
