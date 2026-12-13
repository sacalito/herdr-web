// Copied verbatim from herdr-app src/terminal/demo-stream.ts at 5772389 (for web/core/mock.ts).
// A fake TermStream for demo mode and screenshots: a shell with some git output, then a Claude Code-like
// session that keeps working (spinner, new tool calls) and takes typing in its input box.
// Nothing here talks to a host.
import type { TermStream } from "../core/contract";
import { utf8Decode, utf8Encode } from "../core/bytes";

const E = "\x1b[";
const R = `${E}0m`;
const fg = (n: number) => `${E}38;5;${n}m`;
const rgb = (r: number, g: number, b: number) => `${E}38;2;${r};${g};${b}m`;
const bgRgb = (r: number, g: number, b: number) => `${E}48;2;${r};${g};${b}m`;
const bold = `${E}1m`;
const dim = `${E}2m`;
const red = `${E}31m`;
const green = `${E}32m`;
const yellow = `${E}33m`;
const blue = `${E}34m`;
const magenta = `${E}35m`;
const cyan = `${E}36m`;
const claude = rgb(215, 119, 87);
const border = fg(244);

const PROMPT = `${blue}~/github/sacherd${R} ${magenta}main${R} ${green}❯${R} `;
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const VERBS = ["Cogitating", "Herding", "Wrangling", "Pondering"];

/** Words wrapped to `width`, every line after the first indented. */
function wrap(text: string, width: number, indent = "  "): string[] {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line && line.length + 1 + w.length > width) {
      out.push(line);
      line = indent + w;
    } else line = line ? `${line} ${w}` : w;
  }
  if (line) out.push(line);
  return out;
}
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);

function shellHistory(lines: number, cols: number): string[] {
  const out: string[] = [];
  // older output first: a test run, as long as the history asked for
  const files = ["core/hc", "core/world-builder", "core/layout", "core/bytes", "terminal/protocol", "ui/theme", "ui/status"];
  const cases = ["decodes a split frame", "keeps unknown fields", "reconnects after a drop", "orders spaces by name", "maps ansi colors", "wraps wide characters", "quotes a path"];
  if (lines > 0) out.push(`${PROMPT}npm test`, "", `${dim}> sacherd@0.1.0 test${R}`, `${dim}> vitest run${R}`, "");
  for (let i = 0; i < lines; i++) {
    const f = `${files[i % files.length]}.test.ts`;
    const ms = ` ${(i * 7) % 23}ms`;
    const c = cut(cases[(i * 3 + (i >> 3)) % cases.length]!, cols - f.length - ms.length - 7);
    out.push(` ${green}✓${R} ${f} ${dim}›${R} ${c}${dim}${ms}${R}`);
  }
  if (lines > 0) out.push("", ` ${dim}Test Files${R}  ${bold}${green}${files.length} passed${R} (${files.length})`, ` ${dim}     Tests${R}  ${bold}${green}${lines} passed${R} (${lines})`, "");
  out.push(
    `${PROMPT}git status -sb`,
    `## ${green}main${R}...${red}origin/main${R} [ahead ${green}2${R}]`,
    ` ${red}M${R} src/terminal/KeyBar.tsx`,
    ` ${red}M${R} src/terminal/TerminalView.tsx`,
    `${red}??${R} src/terminal/demo-stream.ts`,
    `${PROMPT}git log --oneline -4`,
    `${yellow}a41c9e2${R} ${yellow}(${bold}${cyan}HEAD -> ${green}main${R}${yellow})${R} terminal: pinch to zoom`,
    `${yellow}7d03b1f${R} key bar: sticky ctrl`,
    `${yellow}c95e6aa${R} ${yellow}(${bold}${red}origin/main${R}${yellow})${R} core: reattach after a drop`,
    `${yellow}18f2d40${R} first screen`,
    `${PROMPT}claude`,
  );
  return out;
}

function welcome(cols: number): string[] {
  const w = Math.min(cols, 46) - 2;
  const row = (plain: string, styled = plain) => `${claude}│${R} ${styled}${" ".repeat(Math.max(0, w - 2 - plain.length))} ${claude}│${R}`;
  return [
    `${claude}╭${"─".repeat(w)}╮${R}`,
    row("✻ Welcome to Claude Code!", `${claude}✻${R} Welcome to ${bold}Claude Code${R}!`),
    row(""),
    row("  /help for help", `  ${dim}/help for help${R}`),
    row("  cwd: ~/github/sacherd", `  ${dim}cwd: ~/github/sacherd${R}`),
    `${claude}╰${"─".repeat(w)}╯${R}`,
    "",
  ];
}

function userLine(text: string, cols: number): string[] {
  return [...wrap(`> ${text}`, cols - 1).map((l) => `${dim}${l}${R}`), ""];
}
function say(text: string, cols: number): string[] {
  const [first = "", ...rest] = wrap(text, cols - 3);
  return [`● ${first}`, ...rest, ""];
}
function tool(name: string, arg: string, result: string, cols: number, body: string[] = []): string[] {
  return [`${green}●${R} ${bold}${name}${R}(${cut(arg, cols - name.length - 5)})`, `  ${dim}⎿${R}  ${dim}${cut(result, cols - 6)}${R}`, ...body, ""];
}
function diff(cols: number): string[] {
  const line = (n: number, sign: " " | "+" | "-", code: string) => {
    const text = cut(`${String(n).padStart(3)} ${sign} ${code}`, cols - 6);
    const pad = " ".repeat(Math.max(0, cols - 6 - text.length));
    if (sign === "+") return `     ${bgRgb(34, 68, 44)}${rgb(190, 230, 190)}${text}${pad}${R}`;
    if (sign === "-") return `     ${bgRgb(92, 40, 48)}${rgb(240, 190, 195)}${text}${pad}${R}`;
    return `     ${dim}${text}${R}`;
  };
  return [
    line(41, " ", "const arrow = (k: string) =>"),
    line(42, "-", "  `\\x1b[${k}`;"),
    line(42, "+", "  (app: boolean) =>"),
    line(43, "+", "    `\\x1b${app ? \"O\" : \"[\"}${k}`;"),
    line(44, " ", "const keys = ["),
  ];
}

/** What the agent does next, one step every couple of seconds. */
function steps(cols: number): string[][] {
  return [
    tool("Bash", "npx tsc --noEmit", "(No content)", cols),
    tool("Bash", "git diff --stat", "2 files changed, 9 insertions(+), 3 deletions(-)", cols),
    say("Arrows now follow the program's cursor mode: vim and less get ESC O A, the shell gets ESC [ A.", cols),
  ];
}

export type DemoStreamOptions = { cols: number; rows: number; history?: number };

/** A TermStream that plays the demo. The first chunk is the history replay, as with a real attach. */
export function createDemoStream(opts: DemoStreamOptions): TermStream {
  let cols = Math.max(20, opts.cols);
  const history = Math.max(0, (opts.history ?? 500) - 60);
  let dataCb: ((b: Uint8Array) => void) | null = null;
  let closeCb: ((reason: string) => void) | null = null;
  const pending: string[] = [];
  let closed = false;

  let input = "";
  let working = true;
  let frame = 0;
  let seconds = 12;
  let tokens = 1200;
  let step = 0;
  /** what was said after the scripted start: replayed on a resize */
  let extra: ((cols: number) => string[])[] = [];

  const emit = (s: string) => {
    if (closed) return;
    if (dataCb) dataCb(utf8Encode(s));
    else pending.push(s);
  };

  const transcript = () => [
    ...shellHistory(history, cols),
    ...welcome(cols),
    ...userLine("make the key bar arrows follow the cursor mode", cols),
    ...say("I'll look at how the key bar sends its arrows.", cols),
    ...tool("Read", "src/terminal/KeyBar.tsx", "Read 142 lines", cols),
    ...tool("Update", "src/terminal/KeyBar.tsx", "Updated with 2 additions and 1 removal", cols, diff(cols)),
    ...extra.flatMap((f) => f(cols)),
  ];

  const spinnerLine = () =>
    working
      ? `${claude}${SPINNER[frame % SPINNER.length]} ${VERBS[Math.floor(seconds / 9) % VERBS.length]}…${R} ${dim}(${seconds}s · ↓ ${(tokens / 1000).toFixed(1)}k tokens · ${bold}esc${R}${dim} to interrupt)${R}`
      : "";
  // the live part under the transcript: spinner, blank, input box (3 lines), mode line. The cursor rests in the box.
  const live = () => {
    const w = cols - 2;
    const shown = input.slice(-(w - 4));
    return [
      fitLine(spinnerLine(), cols),
      "",
      `${border}╭${"─".repeat(w)}╮${R}`,
      `${border}│${R} > ${shown}${" ".repeat(Math.max(0, w - 3 - shown.length))}${border}│${R}`,
      `${border}╰${"─".repeat(w)}╯${R}`,
      `  ${magenta}⏵⏵ accept edits on${R} ${dim}(shift+tab to cycle)${R}`,
    ];
  };
  const restCursor = () => `${E}2A${E}${5 + Math.min(input.length, cols - 6)}G`;
  /** Redraws the live part, with new transcript lines above it. */
  const redraw = (above: string[] = []) => emit(`${E}3A\r${E}J${[...above, ...live()].join("\r\n")}${restCursor()}`);
  const replay = () => emit(`${E}H${E}2J${E}3J${[...transcript(), ...live()].join("\r\n")}${restCursor()}`);

  // the spinner line can wrap on a narrow screen: keep it to one line
  const tick = () => {
    if (!working) return;
    frame++;
    if (frame % 8 === 0) {
      seconds++;
      tokens += 40 + ((frame * 37) % 90);
    }
    if (frame % 20 === 0) {
      const all = steps(cols);
      if (step < all.length) {
        const i = step++;
        extra.push((c) => steps(c)[i]!);
        if (step === all.length) working = false;
        return redraw(all[i]);
      }
    }
    emit(`${E}s${E}3A\r${E}2K${fitLine(spinnerLine(), cols)}${E}u`);
  };
  const timer = setInterval(tick, 120);

  const submit = () => {
    const text = input.trim();
    input = "";
    if (!text) return redraw();
    const answer = "Demo mode: nothing is connected, so this is as far as I go. Add a host to talk to a real agent.";
    extra.push((c) => [...userLine(text, c), ...say(answer, c)]);
    redraw([...userLine(text, cols), ...say(answer, cols)]);
  };

  const type = (s: string) => {
    // skip escape sequences (arrows, focus reports); Esc alone or Ctrl+C interrupts
    for (let i = 0; i < s.length; i++) {
      const ch = s[i]!;
      if (ch === "\x1b") {
        const m = /^\x1b(?:\[[0-9;?<]*[ -/]*[@-~]|O.)/.exec(s.slice(i));
        if (m) {
          i += m[0].length - 1;
          continue;
        }
        if (s[i + 1] === "\r") {
          input += " ";
          i++;
          continue;
        }
      }
      if (ch === "\x1b" || ch === "\x03") {
        if (working) {
          working = false;
          extra.push(() => [`  ${dim}⎿${R}  ${red}Interrupted by user${R}`, ""]);
          redraw([`  ${dim}⎿${R}  ${red}Interrupted by user${R}`, ""]);
        }
      } else if (ch === "\r" || ch === "\n") submit();
      else if (ch === "\x7f" || ch === "\b") input = input.slice(0, -1);
      else if (ch === "\x15") input = "";
      else if (ch >= " ") input += ch;
    }
    redraw();
  };

  replay();

  return {
    onData(cb) {
      dataCb = cb;
      if (pending.length) cb(utf8Encode(pending.splice(0).join("")));
    },
    onClose(cb) {
      closeCb = cb;
    },
    write(bytes) {
      if (!closed) type(typeof bytes === "string" ? bytes : utf8Decode(bytes));
    },
    resize(c) {
      if (closed || c === cols) return;
      cols = Math.max(20, c);
      replay();
    },
    focus() {},
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      closeCb?.("detached");
    },
  };
}

/** Cuts a styled line to `cols` visible characters, so it never wraps. */
function fitLine(s: string, cols: number): string {
  let seen = 0;
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\x1b") {
      const end = s.indexOf("m", i);
      out += s.slice(i, end + 1);
      i = end;
      continue;
    }
    if (seen >= cols - 1) continue;
    out += s[i];
    seen++;
  }
  return out + R;
}

/** Drop-in for HerdrSession.attach in demo mode. */
export const demoAttach = (_address: string, opts: DemoStreamOptions): Promise<TermStream> => Promise.resolve(createDemoStream(opts));
