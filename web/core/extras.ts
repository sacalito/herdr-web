// Copied verbatim from herdr-app src/core/extras.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Session features beyond the herdr-web port: start an agent (item 9), search transcripts (31),
// slash commands and skills (33), push registration (1). Each runs through hc on the right machine.
import type { ChatMessage, SearchHit, SlashCommand } from "./contract";
import type { Caller } from "./layout";
import { spaceNew, tabNew } from "./layout";
import { b64text } from "./bytes";
import { classifyUserText } from "./transcript";

const on = (m: string | null) => (m ? { on: m } : {});
type Exec = { code: number | null; stdout: string; stderr: string };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Start an agent (item 9): a new tab (or space) whose terminal runs the program, labeled like
// herdr-web's tabs, then the first prompt once the program is ready.

export type Program = "claude" | "claude-resume" | "codex" | "shell";
export const PROGRAM_ARGV: Record<Program, string[] | undefined> = {
  claude: ["claude"],
  "claude-resume": ["claude", "--resume"],
  codex: ["codex"],
  shell: undefined,
};

/** Ready = the program reported a status other than working (Claude Code / Codex say "idle" once up), at most 30 s. */
export async function waitReady(hc: Caller, address: string, maxMs = 30_000): Promise<void> {
  const end = Date.now() + maxMs;
  const t0 = Date.now();
  while (Date.now() < end) {
    try {
      const t = await hc.call<{ status?: { state?: string } | null; state?: string }>("terminal.get", { terminal: address });
      const st = t.status?.state;
      if (st && st !== "working") return;
      if (t.state && t.state !== "running" && t.state !== "live") return;
    } catch {}
    // a program that never reports status: a few seconds of patience, then go
    if (Date.now() - t0 > 8_000) return;
    await sleep(500);
  }
}

export async function startAgent(
  hc: Caller,
  opts: { space?: string; machine?: string | null; folder: string; program: Program; prompt?: string },
): Promise<string> {
  const argv = PROGRAM_ARGV[opts.program];
  const made = opts.space ? await tabNew(hc, opts.space, opts.folder, argv) : await spaceNew(hc, opts.machine ?? null, "", opts.folder, argv);
  const address = made.terminal;
  if (opts.prompt?.trim()) {
    await waitReady(hc, address);
    await hc.call("terminal.send", { terminal: address, text: opts.prompt });
  }
  return address;
}

// ---------------------------------------------------------------------------------------------
// Search (item 31): one exec per machine greps the newest transcripts (fixed string, case blind,
// a few hits per file), only user / assistant lines, cut to 3000 bytes; the phone makes snippets.

// args after q and lim: transcript folders, or "cfg:<Claude config folder>" (all its projects; "cfg:" alone = ~/.claude)
export const SEARCH = String.raw`q="$1"; lim="$2"; shift 2
if [ $# -eq 0 ]; then set -- "cfg:"; fi
# every root's files, then the newest 200 of all of them (a root listed first could fill them all); paths may hold spaces
all=$(for d in "$@"; do case "$d" in
  cfg:*) c=$(printf %s "$d" | cut -c5-); [ -n "$c" ] || c="$HOME/.claude"; ls -d "$c"/projects/*/*.jsonl 2>/dev/null;;
  *) ls -d "$d"/*.jsonl 2>/dev/null;;
esac; done | awk '!seen[$0]++')
files=""; [ -n "$all" ] && files=$(printf '%s\n' "$all" | tr '\n' '\0' | xargs -0 ls -t 2>/dev/null | head -n 200)
# one file per line (a path may hold spaces)
IFS='
'
n=0
for f in $files; do
  out=$(grep -a -i -F -m 5 -- "$q" "$f" | grep -a -E '"type":"(user|assistant)"' | cut -c1-3000)
  [ -n "$out" ] || continue
  printf '@@\t%s\t%s\n' "$f" "$(date -r "$f" +%s 2>/dev/null || stat -c %Y "$f")"
  grep -a '"type":"ai-title"' "$f" | tail -n 1 | cut -c1-400
  printf '%s\n' "$out"
  n=$((n + $(printf '%s\n' "$out" | wc -l)))
  [ "$n" -ge "$lim" ] && break
done
exit 0`;

/** The readable text of a transcript line: a typed prompt or the assistant's text (not tool output). */
function lineText(line: string): string | null {
  let d: any;
  try {
    d = JSON.parse(line);
  } catch {
    return null;
  }
  if (d?.isMeta || d?.isSidechain) return "";
  const c = d?.message?.content;
  if (typeof c === "string") return d.type === "user" ? (classifyUserText(c)?.text ?? "") : c;
  if (!Array.isArray(c)) return "";
  return c
    .filter((b: any) => b?.type === "text")
    .map((b: any) => String(b.text ?? ""))
    .join("\n");
}

/** ~160 characters around the first match, one line. */
export function snippet(text: string, query: string, around = 70): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const i = flat.toLowerCase().indexOf(query.toLowerCase());
  if (i < 0) return flat.slice(0, 2 * around);
  const a = Math.max(0, i - around);
  const b = Math.min(flat.length, i + query.length + around);
  return (a > 0 ? "…" : "") + flat.slice(a, b) + (b < flat.length ? "…" : "");
}

/** Parses SEARCH output of one machine. `sessions` maps a sessionId to the agent following it. */
export function parseSearch(out: string, query: string, machine: string | null, sessions: Map<string, string>): SearchHit[] {
  const hits: SearchHit[] = [];
  let file = { sessionId: "", mtime: 0, title: undefined as string | undefined };
  for (const line of out.split("\n")) {
    if (line.startsWith("@@\t")) {
      const [, path, mtime] = line.split("\t");
      const sessionId = (path ?? "").replace(/^.*\//, "").replace(/\.jsonl$/, "");
      file = { sessionId, mtime: Number(mtime) * 1000 || 0, title: undefined };
      continue;
    }
    if (!line || !file.sessionId) continue;
    if (line.includes('"type":"ai-title"')) {
      try {
        file.title = JSON.parse(line).aiTitle;
      } catch {}
      continue;
    }
    let text = lineText(line);
    if (text === "") continue; // matched only inside tool input / output
    if (text === null) {
      // cut short: the raw window around the match, unescaped roughly
      text = line.replace(/\\n/g, " ").replace(/\\"/g, '"');
      if (!text.toLowerCase().includes(query.toLowerCase())) continue;
    } else if (!text.toLowerCase().includes(query.toLowerCase())) continue;
    const ts = /"timestamp":"([^"]+)"/.exec(line)?.[1];
    hits.push({
      ...(sessions.get(file.sessionId) ? { address: sessions.get(file.sessionId) } : {}),
      sessionId: file.sessionId,
      ...(file.title ? { title: file.title } : {}),
      machine,
      text: snippet(text, query),
      time: (ts && Date.parse(ts)) || file.mtime,
    });
  }
  return hits;
}

/**
 * Search in the copy on the phone (item 10 of the hardening plan): the same text the machine search looks
 * at (what the person typed, the assistant's text; no tool output, thinking or system lines), one hit per
 * text block, newest first. Pure and synchronous: works offline.
 */
export function searchMessages(messages: readonly ChatMessage[], query: string, base: Omit<SearchHit, "text" | "time">, limit: number): SearchHit[] {
  const q = query.trim().toLowerCase();
  const hits: SearchHit[] = [];
  if (!q) return hits;
  for (let i = messages.length - 1; i >= 0 && hits.length < limit; i--) {
    const m = messages[i]!;
    if (m.role !== "user" && m.role !== "assistant") continue;
    for (const b of m.blocks) {
      if (b.kind !== "text" || !b.text.toLowerCase().includes(q)) continue;
      hits.push({ ...base, text: snippet(b.text, query), time: m.time, local: true });
      if (hits.length >= limit) break;
    }
  }
  return hits;
}

/** The same hit found on the phone and on the machine: same session, same words around the match. */
export function hitKey(h: SearchHit, query: string): string {
  const flat = h.text.replace(/…/g, "").replace(/\s+/g, " ").trim().toLowerCase();
  const q = query.trim().toLowerCase();
  const i = flat.indexOf(q);
  const around = i < 0 ? flat.slice(0, 60) : flat.slice(Math.max(0, i - 30), i + q.length + 30);
  return `${h.sessionId}\u0000${around}`;
}

/** Phone hits first, then the machines' hits that are not among them (each list keeps its order). */
export function mergeHits(local: SearchHit[], remote: SearchHit[], query: string): SearchHit[] {
  const seen = new Set(local.map((h) => hitKey(h, query)));
  return [...local, ...remote.filter((h) => !seen.has(hitKey(h, query)))];
}

export async function searchMachine(hc: Caller, machine: string | null, query: string, limit: number, dirs: string[], sessions: Map<string, string>): Promise<SearchHit[]> {
  const r = await hc.call<Exec>("machine.exec", { argv: ["sh", "-c", SEARCH, "sh", query, String(limit), ...dirs], ...on(machine), timeout: 30 });
  if (r.code !== 0) return [];
  return parseSearch(b64text(r.stdout), query, machine, sessions);
}

// ---------------------------------------------------------------------------------------------
// Slash commands and skills (item 33): <config>/commands/**/*.md, <config>/skills/*/SKILL.md (<config> = the
// agent's Claude config folder, default ~/.claude) and the same under the project's .claude; description from
// the frontmatter. Plus each program's built-ins.

export const COMMANDS = String.raw`proj="$1"; cfg="$2"; [ -n "$cfg" ] || cfg="$HOME/.claude"
md() { src="$1"; dir="$2"; [ -d "$dir" ] || return 0
  find "$dir" -name '*.md' -type f 2>/dev/null | head -n 300 | while IFS= read -r f; do
    name=$(printf %s "$f" | sed "s#^$dir/##; s#\.md\$##; s#/#:#g")
    d=$(head -n 20 "$f" | sed -n 's/^description: *//p' | head -n 1)
    printf '%s\t%s\t%s\n' "$src" "$name" "$d"
  done; }
skills() { dir="$1"; [ -d "$dir" ] || return 0
  for f in "$dir"/*/SKILL.md; do [ -f "$f" ] || continue
    d=$(head -n 20 "$f" | sed -n 's/^description: *//p' | head -n 1)
    printf 'skill\t%s\t%s\n' "$(basename "$(dirname "$f")")" "$d"
  done; }
md user "$cfg/commands"
[ -n "$proj" ] && md project "$proj/.claude/commands"
skills "$cfg/skills"
[ -n "$proj" ] && skills "$proj/.claude/skills"
exit 0`;

const CLAUDE_BUILTINS: [string, string][] = [
  ["clear", "Start a new conversation"],
  ["compact", "Summarize the conversation to free context"],
  ["resume", "Resume a past conversation"],
  ["model", "Choose the model"],
  ["context", "Show what fills the context"],
  ["cost", "Tokens and cost of this session"],
  ["status", "Version, model, account"],
  ["memory", "Edit CLAUDE.md memory"],
  ["init", "Write a CLAUDE.md for this project"],
  ["review", "Review a pull request"],
  ["permissions", "Allow / deny rules for tools"],
  ["agents", "Manage subagents"],
  ["mcp", "MCP servers"],
  ["hooks", "Hooks"],
  ["config", "Settings"],
  ["add-dir", "Add a working folder"],
  ["export", "Export the conversation"],
  ["rewind", "Go back to an earlier point"],
  ["todos", "Show the todo list"],
  ["help", "Help"],
  ["doctor", "Check the installation"],
  ["login", "Sign in"],
  ["logout", "Sign out"],
];
const CODEX_BUILTINS: [string, string][] = [
  ["new", "Start a new conversation"],
  ["compact", "Summarize the conversation to free context"],
  ["model", "Choose the model and effort"],
  ["approvals", "What Codex may do without asking"],
  ["status", "Session configuration and tokens"],
  ["diff", "Show the git diff"],
  ["init", "Write an AGENTS.md"],
  ["mention", "Mention a file"],
  ["review", "Review the changes"],
  ["mcp", "MCP tools"],
  ["logout", "Sign out"],
  ["quit", "Exit Codex"],
];

export function builtinCommands(program: string | undefined): SlashCommand[] {
  const list = program === "codex" ? CODEX_BUILTINS : CLAUDE_BUILTINS;
  return list.map(([name, description]) => ({ name, description, source: "builtin" as const }));
}

/** Parses COMMANDS output (tab-separated source, name, description). Later sources win on equal names. */
export function parseCommands(out: string): SlashCommand[] {
  const byName = new Map<string, SlashCommand>();
  for (const line of out.split("\n")) {
    const [src, name, desc] = line.split("\t");
    if (!name || (src !== "user" && src !== "project" && src !== "skill")) continue;
    const description = (desc ?? "").trim().replace(/^(["'])(.*)\1$/, "$2");
    byName.set(name, { name, ...(description ? { description } : {}), source: src });
  }
  return [...byName.values()];
}

export async function listCommands(hc: Caller, machine: string | null, program: string | undefined, folder: string | undefined, config?: string | null): Promise<SlashCommand[]> {
  const builtins = builtinCommands(program);
  if (program === "codex") return builtins;
  let found: SlashCommand[] = [];
  try {
    const r = await hc.call<Exec>("machine.exec", { argv: ["sh", "-c", COMMANDS, "sh", folder ?? "", config ?? ""], ...on(machine), timeout: 20 });
    if (r.code === 0) found = parseCommands(b64text(r.stdout));
  } catch {}
  const names = new Set(found.map((c) => c.name));
  return [...builtins.filter((b) => !names.has(b.name)), ...found];
}

// ---------------------------------------------------------------------------------------------
// Push registration (item 1): devices in a herdr-core document on the hub's own core, read by herdr-web
// to send APNs / FCM. { devices: { <token>: { platform, name, updatedAt } } }, compare-and-set.

export const PUSH_DOC = "sacherd-push";
export type PushDevice = { platform: "ios" | "android"; token: string; name: string };

export async function registerPushDoc(hc: Caller, device: PushDevice, doc = PUSH_DOC): Promise<void> {
  if (!device.token || device.token.length > 4096) throw new Error("bad push token");
  await updateDevices(hc, doc, (devices) => {
    devices[device.token] = { platform: device.platform, name: device.name, updatedAt: Date.now() };
  });
}

/** This phone off the push list (sign out, notifications turned off). */
export async function unregisterPushDoc(hc: Caller, token: string, doc = PUSH_DOC): Promise<void> {
  await updateDevices(hc, doc, (devices) => {
    delete devices[token];
  });
}

/** Read-modify-write of the push document's devices, compare-and-set, unknown fields kept. */
async function updateDevices(hc: Caller, doc: string, change: (devices: Record<string, unknown>) => void): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const got = await hc.call<{ value: any; version: number }>("doc.get", { name: doc });
    const value = got.value && typeof got.value === "object" && !Array.isArray(got.value) ? { ...got.value } : {};
    const devices = value.devices && typeof value.devices === "object" ? { ...value.devices } : {};
    change(devices);
    value.devices = devices;
    try {
      await hc.call("doc.set", { name: doc, value, version: got.version });
      return;
    } catch (e) {
      const now = await hc.call<{ version: number }>("doc.get", { name: doc }).catch(() => null);
      if (!now || now.version === got.version) throw e;
    }
  }
  throw new Error("the push document kept changing; try again");
}
