// Copied verbatim from herdr-app src/core/input.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// The agent's input box, both ways (chat <-> terminal sync, src/ui/chat/input-sync.ts).
// Read: Claude Code's box is a rule line, "❯ " + what is typed (word-wrapped, continuation rows indented 2), a rule
// line. Its placeholder ("Try ...") and autocomplete ghost text are dim: left out (screen.ts inputBox). Wrapped rows
// and real line breaks look the same on screen; a row break where the next word would still have fit is a real one.
// Write: typed as keys (never as a paste: Claude Code folds a burst of ~1000+ characters, or a paste, into
// "[Pasted text #1]"), newlines as Esc+CR (its Alt+Enter), in pieces of PIECE characters. Seen 2026-12-11, v2.1.346.

/** characters per write: a single burst of ~1000+ becomes "[Pasted text]" */
export const PIECE = 200;
const NL = "\x1b\r";
const CTRL_U = "\x15";
const BS = "\x7f";
/** removing more than this from the end = clear the box and type it all again */
const MAX_BACKSPACES = 40;

/**
 * Rows of the box (prompt and indent already removed) back to the text typed. `cols` = the terminal's width.
 * Claude Code wraps a few columns before the edge (2026-12-11: at 200 columns a row ended at 193 with a 3-letter
 * word next), so a break is a real line break only when the next word would clearly have fit (MARGIN).
 */
const MARGIN = 12;
export function joinInputRows(rows: string[], cols: number): string {
  const fit = Math.max(1, cols - MARGIN);
  let out = rows[0] ?? "";
  for (let i = 1; i < rows.length; i++) {
    const prev = rows[i - 1]!;
    const next = rows[i]!;
    const word = next.split(/\s/)[0] ?? "";
    if (!prev || !next) out += "\n" + next;
    // one word longer than a row (a URL): cut where the row ended
    else if (!/\s/.test(prev) && prev.length >= fit) out += next;
    // the next word would have fit on that row: the person broke the line
    else if (prev.length + 1 + word.length <= fit) out += "\n" + next;
    // a wrap (the space at the break is not drawn)
    else out += " " + next;
  }
  return out.replace(/\s+$/, "");
}

/** Text in the box that cannot be followed from the screen (folded pastes, images). */
export const FOLDED = /\[(?:Pasted text|Image) #\d+/;

/** Same text as far as the screen can tell (spacing and line breaks are not reliable on screen). */
export const sameInput = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * A draft that is not typed into the box: "!" and "#" at the start switch Claude Code to another mode, "/" opens its
 * command menu (Enter would pick from it); those go only when sent.
 */
export const typable = (text: string) => !/^[!#/]/.test(text) && !FOLDED.test(text);

const keysOf = (s: string) =>
  s
    .replace(/\t/g, " ")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")
    .replace(/\n/g, NL);

/** Keys that empty the box from its end: Ctrl+U (the screen row) and Backspace (into the row above), enough times. */
export function clearKeys(cur: string): string {
  // Ctrl+U empties one screen row of a wrapped line, not the whole line: one pair per ~20 characters is plenty
  const rows = cur.split("\n").length + Math.ceil(cur.length / 20);
  return (CTRL_U + BS).repeat(Math.min(400, rows + 1)) + CTRL_U;
}

/**
 * The writes that turn the box from `cur` into `next` (cursor at the end, as typing leaves it): the new end typed,
 * a few Backspaces, or the box cleared and typed again. Each piece at most PIECE characters, never splitting a key.
 */
export function inputEdit(cur: string, next: string): string[] {
  const a = [...cur];
  const b = [...next];
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  const removed = a.length - p;
  let lead = "";
  let typed = b.slice(p).join("");
  if (removed > 0) {
    if (removed <= MAX_BACKSPACES && !a.slice(p).includes("\n")) lead = BS.repeat(removed);
    else {
      lead = clearKeys(cur);
      typed = next;
    }
  }
  const out: string[] = lead ? [lead] : [];
  let piece = "";
  let n = 0;
  for (const ch of typed) {
    const k = keysOf(ch);
    if (!k) continue;
    if (n >= PIECE) {
      out.push(piece);
      piece = "";
      n = 0;
    }
    piece += k;
    n++;
  }
  if (piece) out.push(piece);
  return out;
}
