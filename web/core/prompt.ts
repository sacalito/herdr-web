// Copied verbatim from herdr-app src/core/prompt.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// What a blocked agent is asking, read from its screen (terminal.read). Pure, so tests use synthetic screens.
//
// Claude Code and Codex both draw a numbered menu under a question:
//
//    Do you want to proceed?
//    ❯ 1. Yes
//      2. Yes, and don't ask again for ...
//      3. No, and tell Claude what to do differently (esc)
//
// The last run of numbered lines 1..n on the screen is the menu (lines between them, such as option
// descriptions, are skipped). The question is the nearest line above it ending in "?", else the
// nearest text line, else the status message hc reported. Options 1-9 are picked with their number
// key; past 9 with arrows from the highlighted one, then enter. Esc cancels.
import type { ChatActivity, ChatPrompt } from "./contract";

const OPTION = /^(?:([❯›>▶▸●➤→])\s*)?(\d{1,2})[.)]\s+(.*\S)\s*$/;
/** box borders and rules the TUIs draw */
const BORDER = /^[\s│┃║|╭╮╰╯┌┐└┘├┤─━═╌┄┈]+|[\s│┃║|╭╮╰╯┌┐└┘├┤─━═╌┄┈]+$/g;
const RULE = /^[\s─━═╌┄┈\-_]*$/;

function cleanLine(l: string): string {
  return l.replace(/\s+$/, "").replace(BORDER, "").trim();
}

/** a quote bar Claude Code draws left of a question */
const QUOTE_BAR = /^[▎▍▌▏┃│|]\s*/;
const indentOf = (l: string) => /^[\s│┃║|▎▍▌▏]*/.exec(l)![0].length;

const rowEnd = (l: string) => l.replace(/[\s│┃║]+$/, "").length;

/**
 * The question ending at line `at`, with the rows it wrapped from joined back (the AskUserQuestion text wraps
 * over several rows): a row straight above, same indent, that was full (its next word would not fit on it).
 */
function wrappedParagraph(lines: string[], raw: string[], at: number, last = lines[at]!): string {
  const parts = [last.replace(QUOTE_BAR, "")];
  const indent = indentOf(raw[at] ?? "");
  const width = Math.max(...raw.map(rowEnd));
  for (let i = at - 1; i >= Math.max(0, at - 8); i--) {
    const l = lines[i]!;
    if (!l || RULE.test(l) || OPTION.test(l) || /[?:]\s*$/.test(l) || indentOf(raw[i] ?? "") !== indent) break;
    const next = parts[0]!.split(/\s/)[0] ?? "";
    if (rowEnd(raw[i] ?? "") + 1 + next.length <= width) break;
    parts.unshift(l.replace(QUOTE_BAR, ""));
  }
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Drops hints like "(esc)" / "(y)" and checkbox marks from an option label. */
function cleanLabel(l: string): string {
  // a table row (the /model picker: "Opus 5.5 ✔        For complex work…"): its first column
  return l
    .split(/\s{3,}/)[0]!
    .replace(/^\[[ xX✓✔]\]\s*/, "")
    .replace(/^[☐☑☒◯◉○●]\s*/, "")
    .replace(/\s+\((?:esc|[a-z])\)$/i, "")
    .trim();
}

export function parsePrompt(screen: string, statusMsg?: string): ChatPrompt | null {
  const picker = parseResumePicker(screen);
  if (picker) return picker;
  const lines = screen.split("\n").map(cleanLine);
  type Opt = { line: number; n: number; label: string; raw: string; selected: boolean };
  const opts: Opt[] = [];
  lines.forEach((l, i) => {
    const m = OPTION.exec(l);
    if (m) opts.push({ line: i, n: Number(m[2]), label: m[3]!, raw: l, selected: !!m[1] });
  });
  if (!opts.length) return null;

  // the last run 1..n: walk up from the last option while numbers count down to 1
  let end = opts.length - 1;
  let menu: Opt[] | null = null;
  while (end >= 0 && !menu) {
    const run: Opt[] = [opts[end]!];
    for (let j = end - 1; j >= 0 && run[0]!.n > 1; j--) {
      if (opts[j]!.n === run[0]!.n - 1 && run[0]!.line - opts[j]!.line <= 8) run.unshift(opts[j]!);
      else if (opts[j]!.n >= run[0]!.n) break;
    }
    if (run[0]!.n === 1 && run.length >= 2) menu = run;
    else end--;
  }
  if (!menu) return null;

  let question = "";
  const first = menu[0]!.line;
  const raw = screen.split("\n");
  for (let i = first - 1; i >= Math.max(0, first - 12); i--) {
    const l = lines[i]!;
    if (!l || RULE.test(l)) continue;
    if (/\?\s*$/.test(l)) {
      question = wrappedParagraph(lines, raw, i);
      break;
    }
  }
  if (!question) {
    for (let i = first - 1; i >= Math.max(0, first - 4); i--) {
      const l = lines[i]!;
      if (l && !RULE.test(l)) {
        question = wrappedParagraph(lines, raw, i);
        break;
      }
    }
  }
  if (!question) question = statusMsg?.trim() || "The agent is waiting";

  // an option label that wrapped: its full row goes on with the row under it (not a description under a short label)
  const width = Math.max(...raw.map(rowEnd));
  for (const o of menu) {
    for (let i = o.line + 1; i < Math.min(lines.length, o.line + 4); i++) {
      const l = lines[i]!;
      if (!l || RULE.test(l) || OPTION.test(l) || MENU_HINT.test(l)) break;
      if (rowEnd(raw[i - 1] ?? "") + 1 + (l.split(/\s/)[0] ?? "").length <= width) break;
      o.label += " " + l;
    }
  }

  const selectedIdx = Math.max(0, menu.findIndex((o) => o.selected));
  const options = menu.map((o, idx) => {
    let keys: string[];
    if (o.n <= 9) keys = [String(o.n)];
    else {
      const d = idx - selectedIdx;
      keys = [...Array(Math.abs(d)).fill(d > 0 ? "down" : "up"), "enter"];
    }
    return { label: cleanLabel(o.label), keys };
  });
  const hasCancel = menu.some((o) => /\(esc\)\s*$/i.test(o.label));
  if (!hasCancel) options.push({ label: "Cancel", keys: ["esc"] });
  return { question, options };
}

// ---------------------------------------------------------------------------------------------
// What a working agent shows (terminal.read, no history). Claude Code draws a spinner line above its
// input box, Codex a "Working" line:
//
//   ✻ Herding… (13s · ↓ 1.3k tokens · esc to interrupt)
//   ✶ Pondering… (esc to interrupt · ctrl+t to show todos)
//   ✻ Waiting for 3 background agents to finish
//   • Working (12s • esc to interrupt)
//
// Read bottom-up within the last 40 lines: the first line that starts with a spinner glyph and has an
// ellipsis, a "(… esc to interrupt …)" part, or starts with Working / Waiting. Inside the brackets,
// the time is `elapsed`, hints (esc to interrupt, ctrl+t ...) are dropped, the rest is `detail`.
// The running tool: the last "⏺ Name(args)" line above it whose result is still "Running…" or
// not there yet.

const SPIN = /^\s*([✻✶✳✢✽✺❋✦✧✱✲✴✵✷✸✹*·•∗⋅◐◓◑◒◴◵◶◷⣾⣽⣻⢿⡿⣟⣯⣷⠁-⣿])\s+(\S.*?)\s*$/;
const TOOL = /^\s*[⏺●]\s+([A-Za-z][\w.:-]*(?: - [\w .:-]+)?(?: \(MCP\))?\(.*)$/;
const RESULT = /^\s*⎿/;
const HINT = /esc to (?:interrupt|cancel)|ctrl\+\w+ to |shift\+\w+ to |press .* to /i;
const ELAPSED = /^\d+(?:\.\d+)?[hms](?:\s*\d+[ms])*$/;

const screenLines = (screen: string) => screen.split("\n").map((l) => l.replace(/\s+$/, "").replace(/^[│┃|]\s?|\s?[│┃|]$/g, ""));

/** The spinner line's index (bottom-up within the last 40 lines) and its text, or at = -1. */
function findSpinner(lines: string[]): { at: number; text: string } {
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 40); i--) {
    const m = SPIN.exec(lines[i]!);
    if (!m) continue;
    const rest = m[2]!;
    if (/…|\.\.\.|esc to interrupt/i.test(rest) || /^(?:Working|Waiting)\b/.test(rest)) return { at: i, text: rest };
  }
  return { at: -1, text: "" };
}

export function parseActivity(screen: string): ChatActivity | null {
  const lines = screenLines(screen);
  const { at, text } = findSpinner(lines);
  if (at < 0) return null;

  const out: ChatActivity = { line: text };
  const paren = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(text);
  if (paren) {
    out.line = paren[1]!.trim();
    const parts = paren[2]!
      .split(/\s+[·•]\s+/)
      .map((p) => p.trim())
      .filter((p) => p && !HINT.test(p));
    const elapsed = parts.find((p) => ELAPSED.test(p));
    if (elapsed) out.elapsed = elapsed;
    const detail = parts.filter((p) => p !== elapsed).join(" · ");
    if (detail) out.detail = detail;
  }
  if (!out.line) return null;

  // the tool running now: the last tool line above, whose result is "Running…" or not shown yet
  for (let i = at - 1; i >= Math.max(0, at - 60); i--) {
    const m = TOOL.exec(lines[i]!);
    if (!m) continue;
    const after = lines.slice(i + 1, at).filter((l) => l.trim());
    const result = after.find((l) => RESULT.test(l));
    if (!result || /Running…|Running\.\.\.|Waiting…/.test(result)) out.tool = oneLineTool(m[1]!);
    break;
  }
  return out;
}

function oneLineTool(s: string): string {
  const t = s.trim();
  return t.length > 120 ? t.slice(0, 119) + "…" : t;
}

// ---------------------------------------------------------------------------------------------
// Claude Code's own /resume picker (typed in the terminal): a list of past sessions under a
// "Resume Session" title, one highlighted with ❯. Two shapes:
//
//   ❯ Fix the login bug                      (title, then a line with "… ago · N messages")
//     2 hours ago · 45 messages · main
//
//   ❯ 1. 2m ago   1h ago   45   main   Fix the login bug     (older table, numbered)
//
// Its search box takes typed keys, so every option is picked with arrows from the highlighted one,
// then enter (never a number key). Esc cancels.

const PICKER_TITLE = /^(?:Resume (?:Session|a conversation)|Resume session)\b/i;
const META = /\b(?:ago|just now|yesterday)\b|\b\d+\s+messages?\b/i;

export function parseResumePicker(screen: string): ChatPrompt | null {
  const lines = screen.split("\n").map(cleanLine);
  const top = lines.findIndex((l) => PICKER_TITLE.test(l));
  if (top < 0) return null;
  type Item = { label: string; selected: boolean; numbered?: boolean };
  const items: Item[] = [];
  for (let i = top + 1; i < lines.length; i++) {
    const raw = lines[i]!;
    const m = /^([❯›>▶])?\s*(.*)$/.exec(raw)!;
    const selected = !!m[1];
    const text = m[2]!.trim();
    if (!text || RULE.test(text) || /^(?:Search|⌕|🔍)/i.test(text) || /to (?:select|navigate|cancel|search|preview)\b/i.test(text)) continue;
    const numbered = /^(\d{1,3})[.)]\s+(.*)$/.exec(text);
    if (numbered) {
      // table row: the summary is the last column (after the counts and the branch)
      const cols = numbered[2]!.split(/\s{2,}/).filter(Boolean);
      items.push({ label: cols[cols.length - 1] ?? numbered[2]!, selected, numbered: true });
      continue;
    }
    const next = (lines[i + 1] ?? "").trim();
    if (META.test(next) && !META.test(text) && !/^[❯›>▶]?\s*\d{1,3}[.)]\s/.test(next)) {
      items.push({ label: text, selected });
      i++;
    }
  }
  // the older table: only its numbered rows (its header line sits above a row with "ago" in it)
  const rows = items.filter((x) => x.numbered);
  if (rows.length) items.splice(0, items.length, ...rows);
  if (!items.length) return null;
  const sel = Math.max(0, items.findIndex((x) => x.selected));
  const options = items.map((x, idx) => {
    const d = idx - sel;
    return { label: x.label, keys: [...Array(Math.abs(d)).fill(d > 0 ? "down" : "up"), "enter"] };
  });
  options.push({ label: "Cancel", keys: ["esc"] });
  return { question: "Resume which session?", options };
}

// ---------------------------------------------------------------------------------------------
// The answer being written right now (item 27): Claude Code prints the assistant's text under a
// "⏺" / "●" line before it lands in the transcript. The last such block above the spinner, when it
// is text (not a tool call), is the partial answer; its lines lose the glyph and the 2-space indent.

export function parsePartial(screen: string): string | null {
  const lines = screenLines(screen);
  const { at } = findSpinner(lines);
  if (at < 0) return null;
  let start = -1;
  for (let i = at - 1; i >= Math.max(0, at - 200); i--) {
    if (/^\s*[⏺●]\s/.test(lines[i]!)) {
      start = i;
      break;
    }
    if (/^\s*>\s/.test(lines[i]!)) return null; // the prompt the person typed: no answer yet
  }
  if (start < 0 || TOOL.test(lines[start]!)) return null;
  const body = lines.slice(start, at).map((l, k) => (k === 0 ? l.replace(/^\s*[⏺●]\s/, "") : l.replace(/^ {2}/, "")));
  while (body.length && !body[body.length - 1]!.trim()) body.pop();
  if (body.some((l) => RESULT.test("  " + l) && /^⎿/.test(l.trim()))) return null;
  const text = body.join("\n").trim();
  return text || null;
}

/**
 * The messages waiting in Claude Code's queue, as its screen shows them (rows joined with a space; "" = one is
 * queued, its text cannot be read):
 *
 *   ❯ the message, its next rows
 *     indented
 *     ⎿  Queued · ctrl+enter to send now
 */
export function parseQueued(screen: string): string[] {
  const lines = screen.split("\n").map((l) => l.replace(/\u00a0/g, " "));
  const mark = /^\s*⎿\s+Queued\b/;
  return lines.flatMap((l, i) => {
    if (!mark.test(l)) return [];
    const rows: string[] = [];
    for (let j = i - 1; j >= 0 && !mark.test(lines[j]!) && !/^\s*─{3,}/.test(lines[j]!); j--) {
      const start = /^\s*❯(?:\s+(.*))?$/.exec(lines[j]!);
      rows.unshift((start ? (start[1] ?? "") : lines[j]!).trim());
      if (start) return [rows.join(" ").trim()];
    }
    return [""];
  });
}

/** Whitespace-free form, to tell whether a screen preview is already in the transcript. */
export const squash = (s: string) => s.replace(/\s+/g, "");

// ---------------------------------------------------------------------------------------------
// A blocked prompt, completed from the transcript (item 3): the tool call it approves, AskUserQuestion's
// multi-select, and the "tell it what to do instead" option (typing while the menu is open picks it).

type ToolBlockT = NonNullable<ChatPrompt["tool"]>;
const TELL_INSTEAD = /tell (?:claude|codex|it|the agent|me)\b.*(?:differently|instead)|^no,? and tell\b|^type something\b|^other\b|^chat about this\b/i;

export function enrichPrompt(p: ChatPrompt, pending: ToolBlockT | null): ChatPrompt {
  const out: ChatPrompt = { ...p, options: [...p.options] };
  if (pending) out.tool = pending;
  const tell = out.options.find((o) => TELL_INSTEAD.test(o.label));
  if (tell) out.tellInsteadKeys = tell.keys;
  const q = pending?.name === "AskUserQuestion" ? askedQuestion(p, pending) : undefined;
  if (q?.question) out.question = q.question.trim();
  if (q?.options?.length) {
    out.options = out.options.map((o) => {
      const d = q.options!.find((x) => x.label?.trim() === o.label.replace(/\s*\(Recommended\)$/i, "").trim() || x.label?.trim() === o.label)?.description?.trim();
      return d ? { ...o, description: d } : o;
    });
  }
  if (q?.multiSelect) {
    out.multiSelect = true;
    const submit = out.options.findIndex((o) => /^submit\b/i.test(o.label));
    if (submit >= 0) {
      out.submitKeys = out.options[submit]!.keys;
      out.options.splice(submit, 1);
    } else out.submitKeys = ["enter"];
  }
  return out;
}

type AskQ = { question?: string; header?: string; multiSelect?: boolean; options?: { label?: string; description?: string }[] };

/**
 * The AskUserQuestion question on screen now (a call can hold several, one tab each): the one whose text ends
 * with the screen's question, else whose option labels match the menu, else the only one.
 */
function askedQuestion(p: ChatPrompt, pending: ToolBlockT): AskQ | undefined {
  const qs = ((pending.input as { questions?: AskQ[] } | null)?.questions ?? []).filter(Boolean);
  if (qs.length <= 1) return qs[0];
  const screen = squash(p.question);
  const byText = !screen ? undefined : qs.find((q) => q.question && squash(q.question).endsWith(screen));
  if (byText) return byText;
  const labels = new Set(p.options.map((o) => o.label.replace(/\s*\(Recommended\)$/i, "").trim()));
  return qs.find((q) => q.options?.length && q.options.every((o) => labels.has((o.label ?? "").trim())));
}

/**
 * The keys for option `index` of the prompt the person saw, on the screen as it is now: matched by
 * label (the menu may have moved), else by position when the menu has as many options. Null when the
 * menu is gone or changed.
 */
export function keysOnScreen(seen: ChatPrompt, index: number, now: ChatPrompt | null): string[] | null {
  const want = seen.options[index];
  if (!want || !now) return null;
  const same = now.options.find((o) => o.label === want.label);
  if (same) return same.keys;
  return now.options.length === seen.options.length ? now.options[index]!.keys : null;
}

// ---------------------------------------------------------------------------------------------
// Claude Code's first run and /login, read from its screen. There is no transcript yet, and the agent sits
// idle, so these screens never come as a blocked prompt:
//
//   Select login method:                         a numbered menu with a highlighted option (❯)
//   Browser didn't open? Use the url below to sign in (c to copy)
//   https://claude.ai/oauth/authorize?code=true&client_id=…   (wrapped over several rows)
//   Paste code here if prompted >
//   Login successful. Press Enter to continue…
//
// The sign-in link becomes a button and the code a text field (`login`); "Press Enter to continue" a button.

/** characters a URL can hold: a wrapped row of the link is made of these only */
const URL_PART = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const SIGN_IN_URL = /https?:\/\/\S*(?:oauth|authorize)\S*/i;
const CONTINUE = /press enter to continue/i;

/** The sign-in screen: the link joined back from its wrapped rows. */
export function parseLogin(screen: string): ChatPrompt | null {
  const lines = screen.split("\n").map(cleanLine);
  const at = lines.findIndex((l) => SIGN_IN_URL.test(l));
  if (at < 0) return null;
  // only Claude Code's own sign-in screen: an OAuth link in a command or the conversation is no sign-in
  if (!lines.some((l) => /use the url below to sign in|paste (?:the )?code/i.test(l))) return null;
  let url = SIGN_IN_URL.exec(lines[at]!)![0];
  for (let i = at + 1; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l || !URL_PART.test(l)) break;
    url += l;
  }
  const code = lines.some((l) => /paste (?:the )?code/i.test(l));
  return { question: "Sign in to Claude", options: [{ label: "Cancel", keys: ["esc"] }], login: { url, code } };
}

/** "Login successful. Press Enter to continue…", "Security notes: … Press Enter to continue". */
export function parseContinue(screen: string): ChatPrompt | null {
  const lines = screen.split("\n").map(cleanLine);
  const at = lines.findLastIndex((l) => CONTINUE.test(l));
  // at the bottom of the screen (a hint under it at most): the phrase in the conversation is no question
  if (at < 0 || lines.slice(at + 1).filter(Boolean).length > 2) return null;
  // the words before it on its own line ("Login successful."), else a title above ("Security notes:"),
  // else the first line of the block above it
  let question = lines[at]!.replace(/\s*press enter to continue.*$/i, "").trim();
  if (!question) question = lines.slice(Math.max(0, at - 30), at).findLast((l) => /[A-Za-z].*:$/.test(l)) ?? "";
  if (!question) {
    for (let i = at - 1; i >= Math.max(0, at - 30); i--) {
      const l = lines[i]!;
      if (!l || RULE.test(l)) {
        if (question) break;
        continue;
      }
      if (/[A-Za-z]/.test(l)) question = l;
    }
  }
  return { question: question || "Continue", options: [{ label: "Continue", keys: ["enter"] }] };
}

/**
 * A screen of the first run / sign-in while the agent is idle with no transcript: the sign-in link, a menu
 * with a highlighted option (the tips list of a fresh start has none), or "Press Enter to continue".
 */
export function parseSetup(screen: string): ChatPrompt | null {
  const login = parseLogin(screen);
  if (login) return login;
  const lines = screen.split("\n");
  const sel = lines.findLastIndex((l) => /^\s*[│┃║|]?\s*[❯›▶▸➤]\s*\d{1,2}[.)]\s/.test(l));
  // a menu replaces the input box: the input box under it = a numbered message in the conversation
  if (sel >= 0 && !hasInputBelow(lines, sel)) {
    const menu = parsePrompt(screen);
    if (menu) return menu;
  }
  return parseSelectMenu(screen) ?? parseContinue(screen);
}

// ---------------------------------------------------------------------------------------------
// A menu without numbers (Claude Code's folder trust, seen 2026-12-02):
//
//   Quick safety check: Is this a project you created or one you trust? (Like your own code, …)
//   ❯ No, exit
//     Yes, I trust this folder
//   Enter to confirm · Esc to cancel
//
// The options are the lines next to the highlighted one, up to a blank line or the hint line; picked with
// arrows from the highlighted one, then Enter. The question is the text up to the "?" above it.

const SELECTED = /^([❯›▶▸➤])\s*(\S.*)$/;
const MENU_HINT = /enter to (?:confirm|select)|esc to (?:cancel|exit|go back)|↑\/?↓|to navigate/i;

export function parseSelectMenu(screen: string, statusMsg?: string): ChatPrompt | null {
  const lines = screen.split("\n").map(cleanLine);
  const at = lines.findLastIndex((l) => SELECTED.test(l) && !/^\S\s*\d{1,2}[.)]\s/.test(l));
  if (at < 0) return null;
  const isOption = (l: string | undefined) => !!l && !RULE.test(l) && !MENU_HINT.test(l);
  let top = at;
  while (top > 0 && isOption(lines[top - 1]) && at - top < 9 && !/[?:]\s*$/.test(lines[top - 1]!) && !SELECTED.test(lines[top - 1]!)) top--;
  let end = at;
  while (end + 1 < lines.length && isOption(lines[end + 1]) && end - at < 9) end++;
  // a menu has a hint under it (Enter to confirm), else it is just a line with an arrow
  const hint = lines.slice(end + 1, end + 4).some((l) => MENU_HINT.test(l));
  if (!hint || end === top || hasInputBelow(screen.split("\n"), end)) return null;
  const labels = lines.slice(top, end + 1).map((l) => l.replace(/^[❯›▶▸➤]\s*/, "").trim());
  const sel = at - top;
  const options = labels.map((label, i) => {
    const d = i - sel;
    return { label: cleanLabel(label), keys: [...Array(Math.abs(d)).fill(d > 0 ? "down" : "up"), "enter"] };
  });
  let question = "";
  const raw = screen.split("\n");
  for (let i = top - 1; i >= Math.max(0, top - 12) && !question; i--) {
    const q = lines[i]!.indexOf("?");
    if (q >= 0) question = wrappedParagraph(lines, raw, i, lines[i]!.slice(0, q + 1));
  }
  if (!question) question = statusMsg?.trim() || "The agent is waiting";
  if (!options.some((o) => /^(no\b|cancel|exit)/i.test(o.label))) options.push({ label: "Cancel", keys: ["esc"] });
  return { question, options };
}

// ---------------------------------------------------------------------------------------------
// Claude Code's permission mode, from the line under its input box (seen 2026-12-02, v2.1.334):
//   ⏵⏵ bypass permissions on (shift+tab to cycle) · ⏵⏵ auto mode on · ⏸ manual mode on ·
//   ⏵⏵ accept edits on · ⏸ plan mode on
// shift+tab goes to the next one. No line = the default mode (older versions show nothing for it).

const MODE_LINES: [RegExp, string][] = [
  [/bypass permissions on/i, "bypassPermissions"],
  [/auto mode on/i, "auto"],
  [/accept edits on/i, "acceptEdits"],
  [/plan mode on/i, "plan"],
  [/manual mode on/i, "default"],
];

/**
 * The mode the screen shows, as the transcript names it ("default", "acceptEdits", "plan", "auto",
 * "bypassPermissions"); read only under the input box. null = no input box (a menu or a question is open).
 */
export function parseMode(screen: string): string | null {
  const lines = screen.split("\n");
  const input = lines.findLastIndex((l) => INPUT.test(l));
  if (input < 0) return null;
  const below = lines.slice(input + 1);
  // a menu under the last "❯" line (a numbered option, or "Enter to confirm"): a question is open, no input box
  if (below.some((l) => /^\s*[│┃]?\s*[❯›▶▸➤]\s*\d{1,2}[.)]\s/.test(l) || /enter to (?:confirm|select)/i.test(l))) return null;
  for (const l of below) for (const [re, mode] of MODE_LINES) if (re.test(l)) return mode;
  return "default";
}

/** Claude Code's input box line: "❯ " and what is typed (not a numbered menu option) */
const INPUT = /^\s*[│┃]?\s*[❯>](?:\s*$|\s+(?!\d{1,2}[.)]\s))/;

/** An input box line below line `from`: what is above it is the conversation, not an open menu. */
function hasInputBelow(lines: string[], from: number): boolean {
  return lines.slice(from + 1).some((l) => INPUT.test(l));
}
