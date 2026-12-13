// Ported from herdr-app src/ui/chat/Tools.tsx at 5772389 (same exports: ToolBlock, editsOf, patchOf, ToolDiff,
// ToolGroup), DOM version. Tool calls in the chat: compact rows (icon, name, one-line summary) joined into one
// card. Click a row to see what went in and what came back; errors are red; a call still running spins.
// "Open file" opens the file from the agent's machine in a new browser tab (/api/file; the app's /file screen).
// Styles: ./tools.css.
import { Bot, Check, ChevronRight, ExternalLink, FilePen, FilePlus2, FileText, FolderSearch, Globe, ListTodo, Search, SquareTerminal, Wrench, X, type LucideIcon } from "lucide-react";
import { memo, useState } from "react";
import type { ChatBlock } from "../core/contract";
import { Spinner, Tap } from "./kit";
import { useChat } from "./context";
import { DiffCount, DiffLines, lineDiff, patchLines, type DiffLine } from "./Diff";
import { CodeBlock } from "./Markdown";
import "./tools.css";

export type ToolBlock = Extract<ChatBlock, { kind: "tool" }>;

const ICONS: Record<string, LucideIcon> = {
  Bash: SquareTerminal, BashOutput: SquareTerminal, KillShell: SquareTerminal,
  Read: FileText, NotebookRead: FileText,
  Edit: FilePen, MultiEdit: FilePen, NotebookEdit: FilePen,
  Write: FilePlus2,
  Grep: Search, Glob: FolderSearch, LS: FolderSearch,
  TodoWrite: ListTodo,
  WebFetch: Globe, WebSearch: Globe,
  Task: Bot, Agent: Bot,
  apply_patch: FilePen, ExitPlanMode: ListTodo, AskUserQuestion: Wrench,
};

const str = (v: unknown) => (typeof v === "string" ? v : v === undefined || v === null ? "" : JSON.stringify(v, null, 2));
const field = (input: unknown, key: string): unknown => (input && typeof input === "object" ? (input as Record<string, unknown>)[key] : undefined);
const langOf = (path: string) => (/\.([a-z0-9]+)$/i.exec(path)?.[1] ?? "").toLowerCase();

/** The edits of a tool call as {path, before, after}: Edit, MultiEdit (edits[]), Write (a new file). */
export function editsOf(tool: ToolBlock): { path: string; before: string; after: string }[] {
  const { input, name } = tool;
  const path = str(field(input, "file_path") ?? field(input, "path") ?? field(input, "notebook_path"));
  if (name === "Write") return [{ path, before: "", after: str(field(input, "content")) }];
  const many = field(input, "edits");
  if (Array.isArray(many)) return many.map((e) => ({ path, before: str(field(e, "old_string")), after: str(field(e, "new_string")) }));
  if (field(input, "old_string") !== undefined || field(input, "new_string") !== undefined) return [{ path, before: str(field(input, "old_string")), after: str(field(input, "new_string")) }];
  return [];
}

/** A Codex apply_patch body (or any unified diff handed to a tool), else "". */
export function patchOf(tool: ToolBlock): string {
  const body = str(field(tool.input, "patch") ?? field(tool.input, "input") ?? (tool.name === "apply_patch" && typeof tool.input === "string" ? tool.input : ""));
  return /^\*\*\* Begin Patch|^@@ |^diff --git /m.test(body) ? body : "";
}

/** The file on the agent's machine, served by herdr-web (inline view in a new tab). */
const fileUrl = (machine: string | null, path: string) => `/api/file?m=${encodeURIComponent(machine ?? "")}&path=${encodeURIComponent(path)}`;

/** The header over a file's diff: its path, +/- counts, and "Open file" (the file from the agent's machine). */
function FileHead({ path, lines }: { path: string; lines: DiffLine[] }) {
  const chat = useChat();
  const absolute = path.startsWith("/") ? path : chat?.folder && path ? `${chat.folder}/${path}` : "";
  return (
    <div className="chat-file-head">
      <span className="chat-file-path" title={path}><bdi>{path}</bdi></span>
      <DiffCount lines={lines} />
      {!!absolute && chat && (
        <a className="chat-open-file" href={fileUrl(chat.machine, absolute)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} aria-label={`Open ${path}`}>
          <ExternalLink size={13} />
          <span>Open file</span>
        </a>
      )}
    </div>
  );
}

/** What a tool call changes in files, as real line diffs. null when it is not an edit. */
export function ToolDiff({ tool, max }: { tool: ToolBlock; max?: number }) {
  const edits = editsOf(tool);
  const patch = edits.length ? "" : patchOf(tool);
  if (patch) {
    const lines = patchLines(patch);
    return (
      <div>
        <FileHead path={str(field(tool.input, "path")) || "patch"} lines={lines} />
        <DiffLines lines={lines} max={max} />
      </div>
    );
  }
  if (!edits.length) return null;
  return (
    <div>
      {edits.map((e, i) => {
        const lines = lineDiff(e.before, e.after);
        return (
          <div key={i}>
            {i === 0 ? <FileHead path={e.path} lines={edits.length > 1 ? edits.flatMap((x) => lineDiff(x.before, x.after)) : lines} /> : <div className="chat-diff-sep" />}
            <DiffLines lines={lines} max={max} />
          </div>
        );
      })}
    </div>
  );
}

function Detail({ tool }: { tool: ToolBlock }) {
  const { input, result, name } = tool;
  const path = str(field(input, "file_path") ?? field(input, "path") ?? field(input, "notebook_path"));
  let top = null;
  if (name === "Bash" || name === "BashOutput") top = <CodeBlock flat code={str(field(input, "command")) || tool.summary} lang="bash" title="command" />;
  else if (editsOf(tool).length || patchOf(tool)) top = <ToolDiff tool={tool} max={300} />;
  else if (name === "TodoWrite" && Array.isArray(field(input, "todos")))
    top = (
      <div className="chat-tool-todos">
        {(field(input, "todos") as { content?: string; status?: string }[]).map((todo, i) => {
          const done = todo.status === "completed";
          const doing = todo.status === "in_progress";
          return (
            <div key={i} className="chat-todo-row">
              {doing ? (
                <span className="chat-todo-spin"><Spinner size={14} /></span>
              ) : (
                <span className={`chat-todo-box${done ? " done" : ""}`}>{done && <Check size={11} strokeWidth={3.5} />}</span>
              )}
              <span className={`chat-todo-text${done ? " done" : ""}`}>{todo.content}</span>
            </div>
          );
        })}
      </div>
    );
  else if (name === "Read" && path) top = <div className="chat-tool-path">{path}</div>;
  else top = <CodeBlock flat code={str(input)} lang="json" title="input" maxHeight={220} />;

  const showResult = result && result.text.trim() && name !== "TodoWrite";
  return (
    <div className="chat-tool-detail">
      {top}
      {showResult &&
        (result.isError ? (
          <div className="chat-tool-err">{result.text}</div>
        ) : (
          <div className="chat-tool-result">
            <CodeBlock flat code={result.text} lang={name === "Read" ? langOf(path) : ""} title={name === "Read" ? "contents" : "output"} maxHeight={280} />
          </div>
        ))}
      {!result && <div className="chat-tool-label">Running…</div>}
    </div>
  );
}

const ToolRow = memo(function ToolRow({ tool }: { tool: ToolBlock }) {
  const [open, setOpen] = useState(false);
  const Icon = ICONS[tool.name] ?? Wrench;
  const error = !!tool.result?.isError;
  return (
    <div className={`chat-tool${open ? " open" : ""}${error ? " error" : ""}`}>
      <Tap className="chat-tool-row" scale={0.995} onPress={() => setOpen((o) => !o)} label={`${tool.name} ${tool.summary}`}>
        <Icon size={16} className="chat-tool-icon" strokeWidth={2} />
        <span className="chat-tool-name">{tool.name}</span>
        <span className="chat-tool-summary">{tool.summary}</span>
        {/* a subagent (Task / Agent): how far it is */}
        {tool.subagent && (
          <span className="chat-tool-sub">
            {tool.subagent.messages} {tool.subagent.messages === 1 ? "step" : "steps"}{!tool.subagent.done && tool.subagent.lastTool ? ` · ${tool.subagent.lastTool}` : ""}
          </span>
        )}
        {!tool.result || (tool.subagent && !tool.subagent.done) ? <Spinner size={14} /> : error ? <X size={15} className="chat-tool-x" strokeWidth={2.4} /> : null}
        <ChevronRight size={15} className="chat-tool-chevron" />
      </Tap>
      {open && <Detail tool={tool} />}
    </div>
  );
});

/** Consecutive tool calls of one message, joined in one card. */
export const ToolGroup = memo(function ToolGroup({ tools }: { tools: ToolBlock[] }) {
  return (
    <div className="chat-tools">
      {tools.map((tool) => (
        <ToolRow key={tool.id} tool={tool} />
      ))}
    </div>
  );
});
