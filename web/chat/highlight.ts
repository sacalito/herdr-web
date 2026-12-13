// Ported from herdr-app src/ui/chat/highlight.ts at 5772389 (verbatim; colors are CSS var refs here: pass `C`).
// A small syntax highlighter for chat code blocks: comments, strings, numbers, keywords, calls.
// Not a parser: one pass of regexes that is right often enough to make code easy to read.
import type { ThemeColors } from "./theme";

export type Span = { text: string; color?: string; italic?: boolean };

const KEYWORDS = new Set(
  "abstract as async await break case catch class const continue debugger default def del delete do elif else enum export extends final finally fn for from func function go if impl implements import in instanceof interface is lambda let match mod new not of or and package pass private protected pub public raise return self static struct super switch this throw trait try type typeof use var void while with yield then fi done esac echo local readonly SELECT FROM WHERE INSERT INTO UPDATE DELETE CREATE ALTER TABLE ADD COLUMN VALUES SET JOIN ON AND OR NOT NULL select from where insert into update create alter table add column values set join integer text".split(" "),
);
const LITERALS = new Set("true false null undefined None True False nil NaN".split(" "));

const HASH_COMMENT = new Set(["sh", "bash", "zsh", "shell", "py", "python", "rb", "ruby", "yaml", "yml", "toml", "dockerfile", "makefile", "conf", "ini", "r", "perl"]);
const PLAIN = new Set(["", "text", "txt", "plain", "console", "log", "output", "md", "markdown", "gitignore", "env", "csv"]);

export function highlight(code: string, lang: string, c: ThemeColors): Span[] {
  const l = lang.toLowerCase();
  const base = c.terminal_foreground;
  if (PLAIN.has(l)) return [{ text: code, color: base }];
  if (l === "diff" || l === "patch") {
    return code.split("\n").map((line, i, all) => ({
      text: line + (i < all.length - 1 ? "\n" : ""),
      color: line.startsWith("+") ? c.ansi2 : line.startsWith("-") ? c.ansi1 : line.startsWith("@@") ? c.ansi6 : base,
    }));
  }
  const hash = HASH_COMMENT.has(l);
  const sql = l === "sql";
  const comment = hash ? "#[^\\n]*" : sql ? "--[^\\n]*" : "\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/";
  const re = new RegExp(
    `(${comment})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d[\\d_.]*\\b)|([A-Za-z_$][\\w$]*)(?=(\\s*\\()?)|(\\$[A-Za-z_][\\w]*|\\$\\{[^}]*\\})`,
    "g",
  );
  const out: Span[] = [];
  let last = 0;
  for (let m = re.exec(code); m; m = re.exec(code)) {
    if (m[0] === "") {
      re.lastIndex++;
      continue;
    }
    if (m.index > last) out.push({ text: code.slice(last, m.index), color: base });
    const [all, com, str, num, word, call, variable] = m;
    if (com) out.push({ text: all, color: c.ansi8, italic: true });
    else if (str) out.push({ text: all, color: c.ansi2 });
    else if (num) out.push({ text: all, color: c.ansi3 });
    else if (variable) out.push({ text: all, color: c.ansi1 });
    else if (word) {
      if (KEYWORDS.has(word)) out.push({ text: all, color: c.ansi5 });
      else if (LITERALS.has(word)) out.push({ text: all, color: c.ansi3 });
      else if (call !== undefined) out.push({ text: all, color: c.ansi4 });
      else if (/^[A-Z][A-Za-z0-9]*$/.test(word) && word.length > 1) out.push({ text: all, color: c.ansi3 });
      else out.push({ text: all, color: base });
    }
    last = m.index + all.length;
  }
  if (last < code.length) out.push({ text: code.slice(last), color: base });
  return out;
}
