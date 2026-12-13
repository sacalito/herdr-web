// Ported from herdr-app src/ui/chat/PickSheet.tsx at 5772389 (same exports and props), DOM version.
// A list to pick from (prompt history, snippets, models): optional search, rows with a title and a dim second
// line, an optional action on the right of each row.
// Desktop: a centered modal; phones (<= 760 px): a tall bottom sheet. Keys: type to search, ArrowUp/Down move,
// Enter picks the highlighted row, Esc or a click outside closes. Drawn in a portal on <body>.
// `pickSheetOpen()` tells global key handlers (PromptCard's 1-9 / Esc) that a sheet owns the keyboard.
import { Search, X, type LucideIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { IconButton, Tap } from "./kit";
import "./picksheet.css";

export type PickRow = { key: string; title: string; sub?: string; mono?: boolean; badge?: string; action?: { icon: LucideIcon; label: string; onPress: () => void; danger?: boolean } };

// -- which sheets are open (PickSheet, ResumeSheet)
let open = 0;
/** Is a pick sheet (or the resume sheet) open? */
export const pickSheetOpen = () => open > 0;

/**
 * Shared by the sheets: counts it as open, and takes Esc / ArrowUp / ArrowDown / Enter on the window
 * (capture, so nothing under the sheet sees them).
 */
export function useSheetKeys(keys: { onClose: () => void; onMove?: (by: number) => void; onEnter?: () => void }) {
  const ref = useRef(keys);
  ref.current = keys;
  useEffect(() => {
    open++;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      const k = ref.current;
      if (e.key === "Escape") k.onClose();
      else if (e.key === "ArrowDown" && k.onMove) k.onMove(1);
      else if (e.key === "ArrowUp" && k.onMove) k.onMove(-1);
      else if (e.key === "Enter" && !e.shiftKey && k.onEnter && !(e.target instanceof HTMLButtonElement)) k.onEnter();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      open--;
      window.removeEventListener("keydown", onKey, true);
    };
  }, []);
}

/** Keeps the highlighted row in view. */
export function useScrollIntoView(list: RefObject<HTMLElement | null>, index: number) {
  useEffect(() => {
    const el = list.current?.querySelector<HTMLElement>(`[data-row="${index}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [list, index]);
}

function Row({ r, i, active, onPick, onHover }: { r: PickRow; i: number; active: boolean; onPick: (row: PickRow) => void; onHover: (i: number) => void }) {
  return (
    <div data-row={i} onMouseMove={() => !active && onHover(i)}>
      <Tap className={`chat-pick-row${active ? " active" : ""}`} scale={0.995} onPress={() => onPick(r)}>
        <div className="chat-pick-texts">
          <div className={`chat-pick-title${r.mono ? " mono" : ""}`}>{r.title}</div>
          {!!r.sub && <div className="chat-pick-sub">{r.sub}</div>}
        </div>
        {!!r.badge && <span className="chat-pick-badge">{r.badge}</span>}
        {r.action && <IconButton icon={r.action.icon} size={16} label={r.action.label} color={r.action.danger ? "var(--blocked)" : undefined} onPress={r.action.onPress} />}
      </Tap>
    </div>
  );
}

export function PickSheet({ title, rows, onPick, onClose, searchable, empty, footer, tall = true }: { title: string; rows: PickRow[]; onPick: (row: PickRow) => void; onClose: () => void; searchable?: boolean; empty: string; footer?: ReactNode; tall?: boolean }) {
  const [search, setSearch] = useState("");
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return words.length ? rows.filter((r) => words.every((w) => `${r.title} ${r.sub ?? ""}`.toLowerCase().includes(w))) : rows;
  }, [rows, search]);
  useEffect(() => setActive(0), [search]);
  const at = Math.min(active, Math.max(0, shown.length - 1));
  useScrollIntoView(list, at);
  useSheetKeys({
    onClose,
    onMove: (by) => shown.length && setActive((a) => (Math.min(a, shown.length - 1) + by + shown.length) % shown.length),
    onEnter: () => {
      const r = shown[at];
      if (r) onPick(r);
    },
  });

  return createPortal(
    <div className="chat-pick-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`chat-pick-sheet${tall ? " tall" : ""}`} role="dialog" aria-label={title}>
        <div className="chat-pick-grab" />
        <div className="chat-pick-head">
          <div className="chat-pick-heading">{title}</div>
          <IconButton icon={X} label="Close (Esc)" onPress={onClose} />
        </div>
        {searchable && (
          <label className="chat-pick-search">
            <Search size={15} color="var(--dim)" />
            <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search" spellCheck={false} autoComplete="off" aria-label="Search" />
            {!!search && <IconButton icon={X} size={14} label="Clear the search" onPress={() => setSearch("")} />}
          </label>
        )}
        <div className="chat-pick-list" ref={list}>
          {shown.length === 0 ? (
            <div className="chat-pick-empty">{search.trim() ? "Nothing matches." : empty}</div>
          ) : (
            shown.map((r, i) => <Row key={r.key} r={r} i={i} active={i === at} onPick={onPick} onHover={setActive} />)
          )}
          {footer && <div className="chat-pick-footer">{footer}</div>}
        </div>
      </div>
    </div>,
    document.body,
  );
}
