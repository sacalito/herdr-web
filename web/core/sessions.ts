// Copied verbatim from herdr-app src/core/sessions.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// An agent's past Claude Code sessions (for /resume): the .jsonl files in the folder of the transcript
// it follows now (~/.claude/projects/<its folder>/), newest first. One machine.exec for the whole
// list: per file its mtime, a rough message count (user / assistant lines, tool results not counted), the last
// `ai-title` and `last-prompt` entries and the first few typed prompts (lines cut to 3000 bytes).
// grep reads each file once per pattern; 50 files of a few MB each take a fraction of a second.
import type { PastSession } from "./contract";
import { classifyUserText } from "./transcript";

export const MAX_SESSIONS = 50;
const PROMPT_MAX = 160;

/** args: folder, max files. Output per file: "@@\t<id>\t<mtime s>\t<count>" then its found lines. */
export const LIST_SESSIONS = String.raw`cd "$1" 2>/dev/null || exit 3
ls -t | grep '\.jsonl$' | head -n "$2" | while IFS= read -r f; do
  [ -s "$f" ] || continue
  printf '@@\t%s\t%s\t%s\n' "$(basename "$f" .jsonl)" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")" "$(grep -a -E '"type":"(user|assistant)"' "$f" | grep -a -c -v '"type":"tool_result"')"
  grep -a '"type":"ai-title"' "$f" | tail -n 1 | cut -c1-1000
  grep -a '"type":"last-prompt"' "$f" | tail -n 1 | cut -c1-3000
  grep -a -m 12 '"type":"user"' "$f" | grep -a '"content":"' | cut -c1-3000
done`;

const STRING = (key: string) => new RegExp(`"${key}":"((?:\\\\.|[^"\\\\])*)"?`);

/** A JSON string field from a line that may be cut short. */
function field(line: string, key: string): string | undefined {
  const m = STRING(key).exec(line);
  if (!m) return undefined;
  let raw = m[1]!;
  // a cut line can end inside an escape
  raw = raw.replace(/\\u[0-9a-fA-F]{0,3}$|\\$/, "");
  try {
    return JSON.parse(`"${raw}"`);
  } catch {
    return raw;
  }
}

const short = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > PROMPT_MAX ? one.slice(0, PROMPT_MAX - 1) + "…" : one;
};

/** Parses LIST_SESSIONS output. `current` = the sessionId the agent is in now. */
export function parseSessions(out: string, current?: string | null): PastSession[] {
  const list: PastSession[] = [];
  let cur: { id: string; mtime: number; count: number; title?: string; last?: string; prompts: string[] } | null = null;
  const flush = () => {
    if (!cur) return;
    const first = cur.prompts[0];
    const title = cur.title || first;
    const lastPrompt = cur.last || cur.prompts[cur.prompts.length - 1];
    // nothing said in it (a session that only ran a command): not worth resuming, unless it is the one in use
    const isCurrent = !!current && cur.id === current;
    if (title || cur.count > 2 || isCurrent) {
      list.push({
        id: cur.id,
        title: short(title || "Untitled session"),
        ...(lastPrompt ? { lastPrompt: short(lastPrompt) } : {}),
        mtime: cur.mtime * 1000,
        messages: cur.count,
        ...(isCurrent ? { current: true } : {}),
      });
    }
    cur = null;
  };
  for (const line of out.split("\n")) {
    if (line.startsWith("@@\t")) {
      flush();
      const [, id, mtime, count] = line.split("\t");
      cur = { id: id!, mtime: Number(mtime) || 0, count: Number(count) || 0, prompts: [] };
      continue;
    }
    if (!cur || !line) continue;
    if (line.includes('"type":"ai-title"')) cur.title = field(line, "aiTitle") ?? cur.title;
    else if (line.includes('"type":"last-prompt"')) cur.last = field(line, "lastPrompt") ?? cur.last;
    else if (line.includes('"type":"user"') && !/"isMeta":true|"isSidechain":true|"type":"tool_result"/.test(line)) {
      const text = field(line, "content");
      const k = text ? classifyUserText(text) : null;
      if (k?.role === "user" && !k.text.startsWith("/")) cur.prompts.push(k.text);
    }
  }
  flush();
  return list;
}

/** A Claude Code session id: what /resume takes (uuid-ish). */
export const isSessionId = (id: string) => /^[0-9a-fA-F][0-9a-fA-F-]{7,63}$/.test(id);
