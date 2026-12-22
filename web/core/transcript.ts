// Copied verbatim from herdr-app src/core/transcript.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Agent transcripts -> ChatMessage[]. Pure: no I/O, so tests feed it synthetic lines.
//
// Claude Code (~/.claude/projects/<dir>/<session>.jsonl), one JSON entry per line:
// - `assistant`: one content block per line (text | thinking | tool_use), lines of one API message
//   share `message.id`: they become one ChatMessage.
// - `user`: a typed prompt (string or text/image blocks), or `tool_result` blocks that belong to an
//   earlier tool_use (attached to it, no message of their own). `isMeta` / `<system-reminder>` /
//   `<local-command-caveat>` are noise. `<command-name>` = a slash command. `<task-notification>` = system.
// - `attachment` type `queued_command`: a prompt typed while the agent was working (shown as user).
// - everything else (api-request, file-history, mode, turn_duration...) and `isSidechain` entries: skipped.
//
// Codex (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl): `response_item` entries: `message` (user /
// assistant; developer = instructions), `reasoning` (summary), `function_call` / `custom_tool_call`
// and their `*_output` (attached by call_id).
import type { ChatBlock, ChatMessage, ChatMeta, TodoItem } from "./contract";
import { utf8Decode } from "./bytes";

export type ToolBlock = Extract<ChatBlock, { kind: "tool" }>;
type ToolResult = NonNullable<ToolBlock["result"]>;

/** Longest tool result text kept (the chat shows a collapsed row; the rest is in the terminal). */
export const RESULT_MAX = 20_000;
/** an inline image bigger than this (base64 characters) is kept as a placeholder only */
export const IMAGE_MAX = 1024 * 1024;
/** a line longer than this is clipped before JSON.parse (see clipJsonLine) */
export const CLIP_LINE = 2 * 1024 * 1024;
const SUMMARY_MAX = 160;

/** One line, cut to `max`. */
export function oneLine(s: string, max = SUMMARY_MAX): string {
  const line = s.replace(/\s*\n[\s\S]*$/, (m) => (m.trim() ? " …" : "")).trim();
  return line.length > max ? line.slice(0, max - 1) + "…" : line;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

/** The collapsed row of a tool call: the command, the file, the pattern. */
export function toolSummary(name: string, input: unknown): string {
  const i = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof i[k] === "string" && i[k]) return i[k] as string;
    return "";
  };
  switch (name) {
    case "Bash":
    case "PowerShell":
      return oneLine(pick("command") || pick("description"));
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      return oneLine(pick("file_path", "path"));
    case "NotebookEdit":
      return oneLine(pick("notebook_path"));
    case "Grep": {
      const p = pick("pattern");
      const where = pick("path", "glob");
      return oneLine(where ? `${p} in ${where}` : p);
    }
    case "Glob":
      return oneLine(pick("pattern"));
    case "WebFetch":
      return oneLine(pick("url"));
    case "WebSearch":
      return oneLine(pick("query"));
    case "Task":
    case "Agent":
      return oneLine(pick("description", "prompt"));
    case "TodoWrite":
      return Array.isArray(i.todos) ? `${i.todos.length} todos` : "";
    case "Skill":
      return oneLine(pick("skill", "command"));
    case "exec": // codex: a script; its first line
      return oneLine(typeof input === "string" ? input : pick("cmd", "command"));
    case "shell":
    case "shell_command":
    case "exec_command": {
      const c = i.command ?? i.cmd;
      return oneLine(Array.isArray(c) ? c.join(" ") : str(c));
    }
    case "apply_patch": {
      const text = typeof input === "string" ? input : pick("input", "patch");
      const file = /\*\*\* (?:Update|Add|Delete) File: (.+)/.exec(text)?.[1];
      return oneLine(file ?? text);
    }
  }
  if (typeof input === "string") return oneLine(input);
  // anything else (MCP tools...): the first short string argument
  for (const v of Object.values(i)) if (typeof v === "string" && v) return oneLine(v);
  return "";
}

/** A tool result's text, whatever shape it came in. */
function resultText(content: unknown): string {
  let t = "";
  if (typeof content === "string") t = content;
  else if (Array.isArray(content))
    t = content
      .map((c: any) => (typeof c === "string" ? c : c?.type === "text" || c?.type === "input_text" || c?.type === "output_text" ? str(c.text) : c?.type === "image" || c?.type === "input_image" ? "[image]" : ""))
      .filter(Boolean)
      .join("\n");
  return t.length > RESULT_MAX ? t.slice(0, RESULT_MAX) + "\n…" : t;
}

const time = (ts: unknown) => {
  const n = typeof ts === "string" ? Date.parse(ts) : typeof ts === "number" ? ts : NaN;
  return Number.isFinite(n) ? n : 0;
};

const tag = (s: string, name: string) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(s)?.[1]?.trim() ?? "";
const stripAnsi = (s: string) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");

/** What a typed user string is: a prompt, a slash command, system news, or noise (null). */
export function classifyUserText(s: string): { role: "user" | "system"; text: string } | null {
  // Claude Code wraps pasted text (what herdr sends is a paste) in <pasted_content id="x">…</pasted_content id="x">:
  // the person wrote the inside only
  const t = s.replace(/<\/?pasted_content(?: id="[^"]*")?>\n?/g, "").trim();
  if (!t) return null;
  if (t.startsWith("<command-name>") || t.startsWith("<command-message>")) {
    const name = tag(t, "command-name");
    const args = tag(t, "command-args");
    return name ? { role: "user", text: args ? `${name} ${args}` : name } : null;
  }
  if (t.startsWith("<local-command-stdout>") || t.startsWith("<local-command-stderr>")) {
    const out = stripAnsi(tag(t, "local-command-stdout") || tag(t, "local-command-stderr"));
    return out ? { role: "system", text: out } : null;
  }
  if (t.startsWith("<task-notification>")) {
    const summary = tag(t, "summary") || tag(t, "status") || "Task notification";
    return { role: "system", text: summary };
  }
  if (t.startsWith("[Request interrupted")) return { role: "system", text: t.replace(/^\[|\]$/g, "") };
  // reminders, caveats, hook output and other tags the model sees, not the person
  if (/^<[a-z][\w-]*>/.test(t)) return null;
  return { role: "user", text: t };
}

function imageBlock(b: any): ChatBlock | null {
  const src = b?.source;
  if (src?.type === "base64") {
    const data = str(src.data);
    // too big to keep (or clipped by clipJsonLine): the type only, shown as a placeholder
    return data && data.length <= IMAGE_MAX ? { kind: "image", mediaType: str(src.media_type) || "image/png", base64: data } : { kind: "image", mediaType: str(src.media_type) || "image/png" };
  }
  if (b?.type === "input_image" && typeof b.image_url === "string") {
    const m = /^data:([^;]+);base64,(.*)$/.exec(b.image_url);
    return m ? { kind: "image", mediaType: m[1]!, base64: m[2]! } : { kind: "image", mediaType: "image/png" };
  }
  return src ? { kind: "image", mediaType: str(src.media_type) || "image/png" } : null;
}

/** An entry with the byte offset of its line in the file (for stable ids where the entry has none). */
export type Entry = { at: number; value: any };

/** A Transcript as data (dump / restore). */
export type TranscriptState = {
  format: "claude" | "codex";
  messages: ChatMessage[];
  /** byte offset of each message's first line, same order */
  at: number[];
  meta: ChatMeta | null;
  metaAt: Record<keyof ChatMeta, number>;
  maxContext: number;
  todos: TodoItem[] | null;
  todosAt: number;
};

/**
 * The parsed conversation. append() takes newer entries, prepend() older ones (loadEarlier); tool
 * results find their tool call either way. Messages are mutable inside; `changed` lists the ids
 * touched since the last takeChanged().
 */
export class Transcript {
  messages: ChatMessage[] = [];
  private byId = new Map<string, ChatMessage>();
  private tools = new Map<string, ToolBlock>();
  private orphans = new Map<string, ToolResult>();
  private changed = new Set<string>();
  /** byte offset of each message's first line (trimTo moves the read start there) */
  private firstAt = new Map<string, number>();
  private curAt = 0;
  /** model / context / mode, each from the newest entry that had it (byte offset kept, so older pages never override) */
  meta: ChatMeta | null = null;
  private metaAt: Record<keyof ChatMeta, number> = { model: -1, contextPct: -1, mode: -1, effort: -1 };
  /** the largest context seen: more than 200k means a 1M window */
  private maxContext = 0;
  /** the latest TodoWrite list */
  todos: TodoItem[] | null = null;
  private todosAt = -1;
  /** bumped when meta / todos change */
  metaVersion = 0;

  constructor(readonly format: "claude" | "codex") {}

  /**
   * Everything needed to go on from here later (the copy kept on the phone): the newest `keep`
   * messages as they are (not copied: serialize at once) and where each one's first line is.
   */
  dump(keep = Infinity): TranscriptState {
    const messages = this.messages.length > keep ? this.messages.slice(-keep) : this.messages;
    return {
      format: this.format,
      messages,
      at: messages.map((m) => this.firstAt.get(m.id) ?? 0),
      meta: this.meta,
      metaAt: this.metaAt,
      maxContext: this.maxContext,
      todos: this.todos,
      todosAt: this.todosAt,
    };
  }

  /** A transcript as dump() left it (it takes the messages as its own); null when the state is not one. */
  static restore(s: TranscriptState | null | undefined): Transcript | null {
    if (!s || (s.format !== "claude" && s.format !== "codex") || !Array.isArray(s.messages) || !Array.isArray(s.at) || s.at.length !== s.messages.length) return null;
    const t = new Transcript(s.format);
    for (let i = 0; i < s.messages.length; i++) {
      const m = s.messages[i]!;
      if (!m || typeof m.id !== "string" || !Array.isArray(m.blocks)) return null;
      t.messages.push(m);
      t.byId.set(m.id, m);
      t.firstAt.set(m.id, Number(s.at[i]) || 0);
      for (const b of m.blocks) if (b?.kind === "tool" && typeof b.id === "string") t.tools.set(b.id, b);
    }
    t.meta = s.meta ?? null;
    t.metaAt = { model: s.metaAt?.model ?? -1, contextPct: s.metaAt?.contextPct ?? -1, mode: s.metaAt?.mode ?? -1, effort: s.metaAt?.effort ?? -1 };
    t.maxContext = Number(s.maxContext) || 0;
    t.todos = Array.isArray(s.todos) ? s.todos : null;
    t.todosAt = typeof s.todosAt === "number" ? s.todosAt : -1;
    return t;
  }

  /** Byte offset of the first line of the oldest message kept by dump(keep); null when it keeps them all. */
  startOf(keep: number): number | null {
    if (this.messages.length <= keep) return null;
    return this.firstAt.get(this.messages[this.messages.length - keep]!.id) ?? null;
  }

  private setMeta<K extends keyof ChatMeta>(key: K, value: ChatMeta[K]) {
    if (value === undefined || this.curAt < this.metaAt[key]) return;
    this.metaAt[key] = this.curAt;
    if (this.meta?.[key] === value) return;
    this.meta = { ...(this.meta ?? {}), [key]: value };
    this.metaVersion++;
  }

  /** The newest tool call without a result (what a permission prompt approves). */
  pendingTool(): ToolBlock | null {
    for (let i = this.messages.length - 1; i >= Math.max(0, this.messages.length - 20); i--) {
      const m = this.messages[i]!;
      for (let j = m.blocks.length - 1; j >= 0; j--) {
        const b = m.blocks[j]!;
        if (b.kind === "tool") return b.result ? null : b;
      }
      if (m.role === "user") return null;
    }
    return null;
  }

  /** Task / Agent tool calls whose subagent may still run (ids). */
  openSubagents(): string[] {
    const out: string[] = [];
    for (const b of this.tools.values()) if ((b.name === "Task" || b.name === "Agent") && !b.subagent?.done) out.push(b.id);
    return out;
  }

  /** A subagent's progress, from its own transcript (keyed by the Task / Agent tool call id). */
  setSubagent(toolId: string, info: NonNullable<ToolBlock["subagent"]>) {
    const b = this.tools.get(toolId);
    if (!b || JSON.stringify(b.subagent) === JSON.stringify(info)) return;
    b.subagent = info;
    for (const m of this.messages) if (m.blocks.includes(b)) this.touch(m);
  }

  /**
   * Keeps the newest `keep` messages and forgets the rest. Returns the byte offset of the first kept
   * message's first line (where reading back must start again), or null when nothing was dropped.
   */
  trimTo(keep: number): number | null {
    if (this.messages.length <= keep) return null;
    const drop = this.messages.slice(0, this.messages.length - keep);
    this.messages = this.messages.slice(-keep);
    for (const m of drop) {
      this.byId.delete(m.id);
      this.firstAt.delete(m.id);
      this.changed.delete(m.id);
      for (const b of m.blocks) if (b.kind === "tool") this.tools.delete(b.id);
    }
    this.orphans.clear();
    return this.firstAt.get(this.messages[0]!.id) ?? null;
  }

  takeChanged(): Set<string> {
    const c = this.changed;
    this.changed = new Set();
    return c;
  }

  append(entries: Entry[]) {
    const out = this.messages;
    for (const e of entries) this.take(e, out);
  }

  prepend(entries: Entry[]) {
    const older: ChatMessage[] = [];
    for (const e of entries) this.take(e, older, true);
    this.messages = [...older, ...this.messages];
  }

  private touch(m: ChatMessage) {
    this.changed.add(m.id);
  }

  /** Adds blocks to message `id` (made when new). `front` = these blocks are older than what it has. */
  private add(out: ChatMessage[], id: string, role: ChatMessage["role"], t: number, blocks: ChatBlock[], front = false, mergeLast = false) {
    if (!blocks.length) return;
    for (const b of blocks) if (b.kind === "tool") this.registerTool(b);
    let m = this.byId.get(id);
    if (!m && mergeLast) {
      // codex: consecutive assistant items are one message
      const last = out[out.length - 1];
      if (last && last.role === role) m = last;
    }
    if (m) {
      if (front) this.firstAt.set(m.id, Math.min(this.firstAt.get(m.id) ?? this.curAt, this.curAt));
      m.blocks = front ? [...blocks, ...m.blocks] : [...m.blocks, ...blocks];
      this.touch(m);
      return;
    }
    m = { id, role, time: t, blocks };
    this.byId.set(id, m);
    this.firstAt.set(id, this.curAt);
    out.push(m);
    this.touch(m);
  }

  private registerTool(b: ToolBlock) {
    this.tools.set(b.id, b);
    const r = this.orphans.get(b.id);
    if (r) {
      b.result = r;
      this.orphans.delete(b.id);
    }
  }

  private result(toolId: string, r: ToolResult) {
    const b = this.tools.get(toolId);
    if (!b) {
      this.orphans.set(toolId, r);
      return;
    }
    b.result = r;
    for (const m of this.messages) if (m.blocks.includes(b)) this.touch(m);
  }

  private take(e: Entry, out: ChatMessage[], older = false) {
    this.curAt = e.at;
    if (this.format === "claude") this.claude(e, out, older);
    else this.codex(e, out);
  }

  private claude({ at, value: d }: Entry, out: ChatMessage[], older: boolean) {
    if (!d || typeof d !== "object" || d.isSidechain) return;
    const t = time(d.timestamp);
    const id = str(d.uuid) || `l${at}`;
    if (d.type === "mode" && typeof d.mode === "string") return; // "normal": not the permission mode
    if (d.type === "permission-mode" && typeof d.permissionMode === "string") {
      this.setMeta("mode", d.permissionMode);
      return;
    }
    if (d.type === "user" && typeof d.permissionMode === "string") this.setMeta("mode", d.permissionMode);
    if (d.type === "assistant") {
      const msg = d.message ?? {};
      if (typeof msg.model === "string" && msg.model && !msg.model.startsWith("<")) this.setMeta("model", msg.model);
      if (typeof d.effort === "string" && d.effort) this.setMeta("effort", d.effort);
      const u = msg.usage;
      if (u && typeof u === "object") {
        const used = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
        if (used > 0) {
          this.maxContext = Math.max(this.maxContext, used);
          const model = String(msg.model ?? this.meta?.model ?? "");
          const base = contextWindow(model);
          const window = /\[1m\]|-1m\b|1m-context/i.test(model) || this.maxContext > base ? 1_000_000 : base;
          this.setMeta("contextPct", Math.min(100, Math.round((100 * used) / window)));
        }
      }
      for (const b of Array.isArray(msg.content) ? msg.content : [])
        if (b?.type === "tool_use" && b.name === "TodoWrite" && Array.isArray(b.input?.todos) && this.curAt >= this.todosAt) {
          this.todosAt = this.curAt;
          this.todos = b.input.todos.map((x: any) => ({
            text: str(x?.content) || str(x?.activeForm),
            status: x?.status === "in_progress" || x?.status === "completed" ? x.status : "pending",
          }));
          this.metaVersion++;
        }
      const blocks: ChatBlock[] = [];
      for (const b of Array.isArray(msg.content) ? msg.content : []) {
        if (b?.type === "text" && str(b.text).trim()) blocks.push({ kind: "text", text: b.text });
        else if (b?.type === "thinking" && str(b.thinking).trim()) blocks.push({ kind: "thinking", text: b.thinking });
        else if (b?.type === "tool_use") blocks.push({ kind: "tool", id: str(b.id), name: str(b.name), summary: toolSummary(str(b.name), b.input), input: b.input });
        else if (b?.type === "image") {
          const img = imageBlock(b);
          if (img) blocks.push(img);
        }
      }
      // older pages arrive in file order too, but an API message split across two pages merges at its front
      const mid = str(msg.id) || id;
      const existing = this.byId.get(mid);
      this.add(out, mid, "assistant", existing?.time || t, blocks, older && !!existing && !out.includes(existing));
      return;
    }
    if (d.type === "user") {
      if (d.isMeta || d.isCompactSummary || d.isVisibleInTranscriptOnly) return;
      if (d.origin?.kind === "task-notification") {
        const c = d.message?.content;
        const text = typeof c === "string" ? classifyUserText(c)?.text : "";
        if (text) this.add(out, id, "system", t, [{ kind: "text", text }]);
        return;
      }
      const c = d.message?.content;
      if (typeof c === "string") {
        const k = classifyUserText(c);
        if (k) this.add(out, id, k.role, t, [{ kind: "text", text: k.text }]);
        return;
      }
      if (!Array.isArray(c)) return;
      const blocks: ChatBlock[] = [];
      let role: ChatMessage["role"] = "user";
      for (const b of c) {
        if (b?.type === "tool_result") {
          this.result(str(b.tool_use_id), { text: resultText(b.content), isError: !!b.is_error });
        } else if (b?.type === "text") {
          const k = classifyUserText(str(b.text));
          if (!k) continue;
          if (k.role === "system") role = "system";
          blocks.push({ kind: "text", text: k.text });
        } else if (b?.type === "image") {
          const img = imageBlock(b);
          if (img) blocks.push(img);
        }
      }
      this.add(out, id, role, t, blocks);
      return;
    }
    if (d.type === "attachment" && d.attachment?.type === "queued_command") {
      const a = d.attachment;
      const kind = a.origin?.kind;
      if (kind && kind !== "human" && kind !== "task-notification") return; // peers, tools: not the person
      const p = a.prompt;
      const blocks: ChatBlock[] = [];
      let role: ChatMessage["role"] = kind === "task-notification" || a.commandMode === "task-notification" ? "system" : "user";
      const texts = typeof p === "string" ? [p] : Array.isArray(p) ? p.filter((b: any) => b?.type === "text").map((b: any) => str(b.text)) : [];
      for (const x of texts) {
        const k = classifyUserText(x);
        if (!k) continue;
        if (k.role === "system") role = "system";
        blocks.push({ kind: "text", text: k.text });
      }
      if (Array.isArray(p))
        for (const b of p)
          if (b?.type === "image") {
            const img = imageBlock(b);
            if (img) blocks.push(img);
          }
      this.add(out, id, role, t, blocks);
      return;
    }
    if (d.type === "system") {
      if (d.subtype === "compact_boundary") this.add(out, id, "system", t, [{ kind: "text", text: "Conversation compacted" }]);
      else if (d.subtype === "informational" && str(d.content).trim()) this.add(out, id, "system", t, [{ kind: "text", text: stripAnsi(d.content) }]);
      else if ((d.level === "error" || d.level === "warning") && d.subtype !== "local_command" && str(d.content).trim())
        this.add(out, id, "system", t, [{ kind: "text", text: stripAnsi(d.content) }]);
    }
  }

  private codex({ at, value: d }: Entry, out: ChatMessage[]) {
    if (!d || typeof d !== "object") return;
    const t = time(d.timestamp);
    const p = d.payload ?? {};
    const id = `c${at}`;
    if (d.type === "compacted") {
      this.add(out, id, "system", t, [{ kind: "text", text: "Conversation compacted" }]);
      return;
    }
    if (d.type === "turn_context") {
      if (typeof p.model === "string") this.setMeta("model", p.model);
      if (typeof p.approval_policy === "string") this.setMeta("mode", p.approval_policy);
      return;
    }
    if (d.type === "event_msg" && p.type === "token_count") {
      const used = p.info?.last_token_usage?.input_tokens;
      const window = p.info?.model_context_window;
      if (typeof used === "number" && typeof window === "number" && window > 0) this.setMeta("contextPct", Math.min(100, Math.round((100 * used) / window)));
      return;
    }
    if (d.type !== "response_item") return;
    switch (p.type) {
      case "message": {
        if (p.role !== "user" && p.role !== "assistant") return; // developer / system = instructions
        const blocks: ChatBlock[] = [];
        for (const c of Array.isArray(p.content) ? p.content : []) {
          if (c?.type === "input_text" || c?.type === "output_text" || c?.type === "text") {
            const text = str(c.text);
            if (p.role === "user") {
              const k = classifyUserText(text); // <environment_context>, <user_instructions>... = noise
              if (k) blocks.push({ kind: "text", text: k.text });
            } else if (text.trim()) blocks.push({ kind: "text", text });
          } else if (c?.type === "input_image") {
            const img = imageBlock(c);
            if (img) blocks.push(img);
          }
        }
        this.add(out, id, p.role, t, blocks, false, p.role === "assistant");
        return;
      }
      case "reasoning": {
        const text = (Array.isArray(p.summary) ? p.summary : [])
          .map((s: any) => str(s?.text))
          .filter(Boolean)
          .join("\n\n");
        if (text.trim()) this.add(out, id, "assistant", t, [{ kind: "thinking", text }], false, true);
        return;
      }
      case "function_call":
      case "custom_tool_call":
      case "local_shell_call": {
        let input: unknown = p.input ?? p.action;
        if (p.type === "function_call") {
          try {
            input = JSON.parse(str(p.arguments));
          } catch {
            input = p.arguments;
          }
        }
        const name = str(p.name) || (p.type === "local_shell_call" ? "shell" : "tool");
        const callId = str(p.call_id) || str(p.id) || id;
        this.add(out, id, "assistant", t, [{ kind: "tool", id: callId, name, summary: toolSummary(name, input), input }], false, true);
        return;
      }
      case "function_call_output":
      case "custom_tool_call_output":
      case "local_shell_call_output": {
        let o = p.output;
        if (typeof o === "string") {
          // function outputs are often JSON {output, metadata}
          try {
            const j = JSON.parse(o);
            if (j && typeof j === "object" && typeof j.output === "string") o = j.output;
          } catch {}
        }
        this.result(str(p.call_id), { text: resultText(o), isError: false });
        return;
      }
    }
  }
}

/**
 * A huge JSON line (a big tool output, a pasted image) made small before JSON.parse, still valid
 * JSON: every string longer than `maxString` characters is cut there with "… truncated", except a
 * `"data"` string (base64 image) up to IMAGE_MAX, which is kept whole; a bigger one becomes "".
 */
export function clipJsonLine(line: string, maxString = RESULT_MAX): string {
  const out: string[] = [];
  const quote = /["\\]/g;
  let at = 0; // copied up to here
  let i = 0;
  while (i < line.length) {
    const open = line.indexOf('"', i);
    if (open < 0) break;
    // find the closing quote (skipping escapes)
    quote.lastIndex = open + 1;
    let close = -1;
    for (let m = quote.exec(line); m; m = quote.exec(line)) {
      if (m[0] === "\\") {
        quote.lastIndex = m.index + 2;
        continue;
      }
      close = m.index;
      break;
    }
    if (close < 0) break; // unterminated: leave the rest as is (JSON.parse decides)
    const len = close - open - 1;
    const isData = line.endsWith('"data":', open) || line.endsWith('"data": ', open);
    if (isData ? len > IMAGE_MAX : len > maxString) {
      out.push(line.slice(at, open + 1));
      if (!isData) {
        let keep = line.slice(open + 1, open + 1 + maxString);
        // never end inside an escape: a lone backslash or a cut \uXXXX
        keep = keep.replace(/\\u[0-9a-fA-F]{0,3}$/, "");
        const slashes = /\\+$/.exec(keep)?.[0].length ?? 0;
        if (slashes % 2) keep = keep.slice(0, -1);
        out.push(keep, "\\n… truncated");
      }
      at = close;
    }
    i = close + 1;
  }
  out.push(line.slice(at));
  return out.join("");
}

/**
 * Splits bytes into complete JSON lines. Returns the entries (with the byte offset of their line:
 * `baseOffset` = where `bytes` starts in the file) and how many bytes were consumed, up to and
 * including the last newline; an unfinished last line is left for later. Lines over CLIP_LINE are clipped first.
 */
export function parseLines(bytes: Uint8Array, baseOffset: number): { entries: Entry[]; consumed: number } {
  const entries: Entry[] = [];
  let off = 0;
  for (;;) {
    const nl = bytes.indexOf(0x0a, off);
    if (nl < 0) break;
    if (nl > off) {
      let line = utf8Decode(bytes.subarray(off, nl));
      if (line.length > CLIP_LINE) line = clipJsonLine(line);
      if (line.trim())
        try {
          entries.push({ at: baseOffset + off, value: JSON.parse(line) });
        } catch {}
    }
    off = nl + 1;
  }
  return { entries, consumed: off };
}

/** Claude Code's project folder name for a cwd: every character but a-z A-Z 0-9 becomes "-". */
export const claudeProjectDir = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, "-");

/**
 * The context window Claude Code runs a model with. The transcript does not say it (only Claude Code's status
 * line gets `context_window_size`), so it is assumed per model. Used = the LAST answer's input + cache read +
 * cache creation tokens, never a sum over turns.
 * Opus 5.5 and 5.6 = 1M (2026-12-03: 215,942 tokens used, Claude Code's status line said 21%, the app said 54% with the
 * 400k assumed since 2026-12-02 from one /context reading of 12% at 48k). Unknown models: 200k; more than
 * that used once = a 1M window.
 */
export function contextWindow(model: string): number {
  if (/opus-5[-.][56]/i.test(model)) return 1_000_000;
  return 200_000;
}
