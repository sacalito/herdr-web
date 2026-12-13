// Ported from herdr-app src/ui/overlay.tsx at 5772389 (same call signatures), DOM version.
// Things that float above everything: action sheets, confirm and prompt dialogs, toasts.
// Called from anywhere: `sheet({...})`, `await confirm({...})`, `await prompt({...})`, `toast("...")`,
// `attempt("What", () => call())`. `<Overlays />` (mounted once in web/main.tsx) draws them.
// Desktop: the sheet is a small centered menu; phones (<= 760 px): a bottom sheet. Esc or a click outside closes.
// Styles: ./chat.css (`chat-overlay`, `chat-sheet`, `chat-dialog`, `chat-toast`).
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import * as haptics from "./haptics";
import { Button } from "./kit";
import "./chat.css";

export type SheetAction = { label: string; icon?: LucideIcon; danger?: boolean; disabled?: boolean; hint?: string; onPress: () => void };
type SheetSpec = { kind: "sheet"; title?: string; message?: string; actions: SheetAction[] };
type ConfirmSpec = { kind: "confirm"; title: string; message?: string; confirm: string; danger?: boolean; resolve: (ok: boolean) => void };
type PromptSpec = { kind: "prompt"; title: string; message?: string; value?: string; placeholder?: string; confirm: string; mono?: boolean; resolve: (v: string | null) => void };
type Spec = SheetSpec | ConfirmSpec | PromptSpec;
type Toast = { id: number; text: string; kind: "error" | "info" | "ok" };

let current: Spec | null = null;
let toasts: Toast[] = [];
let n = 0;
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

/** One open at a time: a new one cancels the one showing (confirm -> false, prompt -> null). */
function show(spec: Spec) {
  cancel(current);
  current = spec;
  emit();
}

export function sheet(spec: Omit<SheetSpec, "kind">) {
  haptics.tap();
  show({ kind: "sheet", ...spec });
}

export function confirm(spec: Omit<ConfirmSpec, "kind" | "resolve">): Promise<boolean> {
  return new Promise((resolve) => show({ kind: "confirm", ...spec, resolve }));
}

export function prompt(spec: Omit<PromptSpec, "kind" | "resolve">): Promise<string | null> {
  return new Promise((resolve) => show({ kind: "prompt", ...spec, resolve }));
}

export function toast(text: string, kind: Toast["kind"] = "error") {
  const id = ++n;
  toasts = [...toasts.slice(-2), { id, text, kind }];
  if (kind === "error") haptics.fail();
  emit();
  setTimeout(() => {
    toasts = toasts.filter((t) => t.id !== id);
    emit();
  }, kind === "error" ? 5000 : 2200);
}

/** Runs a session call; a failure becomes a toast ("Rename: <why>") instead of an unhandled rejection. */
export async function attempt<T>(what: string, run: () => Promise<T>): Promise<T | undefined> {
  try {
    return await run();
  } catch (e) {
    toast(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  }
}

/** Is a sheet or dialog open? (for global key handlers: Esc belongs to it) */
export const overlayOpen = () => current !== null;

function close() {
  current = null;
  emit();
}

function cancel(spec: Spec | null) {
  if (!spec) return;
  if (spec.kind === "confirm") spec.resolve(false);
  if (spec.kind === "prompt") spec.resolve(null);
}

function dismiss(spec: Spec | null) {
  if (!spec || current !== spec) return;
  cancel(spec);
  close();
}

/** Mount once (web/main.tsx). Also exported as OverlayHost, the app's name. */
export function Overlays() {
  const spec = useSyncExternalStore(subscribe, () => current, () => null);
  const list = useSyncExternalStore(subscribe, () => toasts, () => toasts);

  useEffect(() => {
    if (!spec) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      dismiss(spec);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [spec]);

  return (
    <>
      {spec && (
        <div className={`chat-overlay${spec.kind === "sheet" ? " sheet" : ""}`} onMouseDown={(e) => e.target === e.currentTarget && dismiss(spec)}>
          {spec.kind === "sheet" ? (
            <SheetBody spec={spec} />
          ) : (
            <div className="chat-dialog" role="dialog" aria-modal="true">
              {spec.kind === "confirm" ? <ConfirmBody spec={spec} /> : <PromptBody spec={spec} />}
            </div>
          )}
        </div>
      )}
      {list.length > 0 && (
        <div className="chat-toasts" aria-live="polite">
          {list.map((x) => (
            <div key={x.id} className={`chat-toast ${x.kind}`}>
              <span className="chat-toast-dot" />
              <span className="chat-toast-text">{x.text}</span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}
export const OverlayHost = Overlays;

function SheetBody({ spec }: { spec: SheetSpec }) {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus(), []);
  return (
    <div className="chat-sheet" role="menu" ref={box}>
      <div className="chat-sheet-grab" />
      {!!spec.title && <div className="chat-sheet-title">{spec.title}</div>}
      {!!spec.message && <div className="chat-sheet-message">{spec.message}</div>}
      {spec.actions.map((a) => {
        const Icon = a.icon;
        return (
          <button
            key={a.label}
            type="button"
            role="menuitem"
            className={`chat-sheet-action${a.danger ? " danger" : ""}`}
            disabled={a.disabled}
            onClick={() => {
              // closed first, then run (it may open another overlay or a file picker: still inside the click)
              close();
              a.onPress();
            }}
          >
            {Icon && <Icon size={17} strokeWidth={2} />}
            <span className="chat-sheet-label">{a.label}</span>
            {!!a.hint && <span className="chat-sheet-hint">{a.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}

function ConfirmBody({ spec }: { spec: ConfirmSpec }) {
  const done = (ok: boolean) => {
    spec.resolve(ok);
    close();
  };
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        done(true);
      }}
    >
      <div className="chat-dialog-title">{spec.title}</div>
      {!!spec.message && <div className="chat-dialog-msg">{spec.message}</div>}
      <div className="chat-dialog-buttons">
        <Button label="Cancel" kind="ghost" small onPress={() => done(false)} />
        <AutoFocusSubmit label={spec.confirm} danger={spec.danger} />
      </div>
    </form>
  );
}

/** The confirm button, focused so Enter confirms. */
function AutoFocusSubmit({ label, danger }: { label: string; danger?: boolean }) {
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <button ref={ref} type="submit" className={`chat-btn chat-btn-${danger ? "danger" : "solid"} small`}>
      <span className="chat-btn-label">{label}</span>
    </button>
  );
}

function PromptBody({ spec }: { spec: PromptSpec }) {
  const [value, setValue] = useState(spec.value ?? "");
  const done = (v: string | null) => {
    spec.resolve(v);
    close();
  };
  const ok = value.trim().length > 0;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) done(value.trim());
      }}
    >
      <div className="chat-dialog-title">{spec.title}</div>
      {!!spec.message && <div className="chat-dialog-msg">{spec.message}</div>}
      <input
        className={`chat-dialog-input${spec.mono ? " mono" : ""}`}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoFocus
        onFocus={(e) => e.currentTarget.select()}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        placeholder={spec.placeholder}
      />
      <div className="chat-dialog-buttons">
        <Button label="Cancel" kind="ghost" small onPress={() => done(null)} />
        <button type="submit" className="chat-btn chat-btn-solid small" disabled={!ok}>
          <span className="chat-btn-label">{spec.confirm}</span>
        </button>
      </div>
    </form>
  );
}
