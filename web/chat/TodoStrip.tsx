// Ported from herdr-app src/ui/chat/TodoStrip.tsx at 5772389 (same export), DOM version.
// The agent's todo list (its latest TodoWrite), pinned above the message box: one line when folded
// ("2 of 5 · what it is on now"), the whole list when open. Styles: ./todostrip.css (+ todo rows in ./tools.css).
import { Check, ChevronUp, ListTodo } from "lucide-react";
import { useState } from "react";
import type { TodoItem } from "../core/contract";
import { Spinner, Tap } from "./kit";
import "./tools.css";
import "./todostrip.css";

export function TodoStrip({ todos, working }: { todos: TodoItem[]; working: boolean }) {
  const [open, setOpen] = useState(false);
  const done = todos.filter((x) => x.status === "completed").length;
  const current = todos.find((x) => x.status === "in_progress") ?? todos.find((x) => x.status === "pending");
  if (!todos.length || done === todos.length) return null;
  return (
    <div className={`chat-todos${open ? " open" : ""}`}>
      <Tap className="chat-todos-head" scale={0.99} onPress={() => setOpen((o) => !o)} label={`Todos: ${done} of ${todos.length} done. ${open ? "Hide" : "Show"} the list`}>
        {working && current?.status === "in_progress" ? <Spinner size={14} /> : <ListTodo size={15} className="chat-todos-icon" />}
        <span className="chat-todos-count">{done} of {todos.length}</span>
        <span className="chat-todos-now">{open ? "Todos" : current?.text}</span>
        <ChevronUp size={16} className="chat-todos-chevron" />
      </Tap>
      <div className="chat-todos-bar">
        <div className="chat-todos-fill" style={{ width: `${(done / todos.length) * 100}%` }} />
      </div>
      {open && (
        <div className="chat-todos-list">
          {todos.map((todo, i) => {
            const isDone = todo.status === "completed";
            return (
              <div key={i} className="chat-todo-row">
                {todo.status === "in_progress" ? (
                  <span className="chat-todo-spin"><Spinner size={14} /></span>
                ) : (
                  <span className={`chat-todo-box${isDone ? " done" : ""}`}>{isDone && <Check size={11} strokeWidth={3.5} />}</span>
                )}
                <span className={`chat-todo-text${isDone ? " done" : ""}`}>{todo.text}</span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
