import { useEffect, useState } from "react";
import type { Program, Status } from "../types.ts";

/** Space colors the Herdr app uses for its avatars (mods/spaces MARK). */
const MARK: Record<string, string> = {
  ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a",
};
export const spaceFill = (color: string) => (color.startsWith("#") ? color : MARK[color] ?? MARK.ansi6);

/** The Herdr app's spinner: a faint ring with a turning quarter arc. */
export function Spinner({ className = "st st-spin" }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.2" strokeLinecap="round">
      <circle cx="12" cy="12" r="9.4" strokeOpacity="0.24" />
      <path d="M12 2.6a9.4 9.4 0 0 1 9.4 9.4" />
    </svg>
  );
}

/** working: spinner, blocked: "Needs you", done: dot, idle: ring. */
export function StatusMark({ status }: { status?: Status }) {
  if (status === "working") return <Spinner />;
  if (status === "blocked") return <div className="st st-blocked">Needs you</div>;
  if (status === "done") return <div className="st st-done" />;
  if (status === "idle") return <div className="st st-idle" />;
  return null;
}

/** A program's icon from the Herdr app's icons; one-color ones take the text color. */
export function ProgramIcon({ program, size = 16 }: { program?: Program; size?: 14 | 16 }) {
  if (!program?.icon) return null;
  const cls = size === 14 ? "prog14" : "prog";
  const url = `/herdr/icons/${program.icon}`;
  if (program.tint) return <span className={`${cls} tint`} style={{ maskImage: `url(${url})`, WebkitMaskImage: `url(${url})` }} />;
  return <img className={cls} src={url} alt="" draggable={false} />;
}

/** "<1m", "12m", "3h", "2d" like the Herdr app. */
export function duration(ms: number) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** The time now, ticking every 30 s so ages stay current. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

/** Text that turns into an input on double-click. Enter saves, Escape or leaving cancels. */
export function Editable({ value, className, onSave }: { value: string; className?: string; onSave: (v: string) => void }) {
  const [editing, setEditing] = useState(false);
  if (!editing)
    return (
      <span className={className} onDoubleClick={(e) => (e.stopPropagation(), setEditing(true))} title="Double-click to rename">
        {value}
      </span>
    );
  return (
    <input
      className="rename"
      defaultValue={value}
      autoFocus
      onFocus={(e) => e.target.select()}
      onClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          const v = e.currentTarget.value.trim();
          setEditing(false);
          if (v !== value) onSave(v);
        } else if (e.key === "Escape") setEditing(false);
      }}
      onBlur={() => setEditing(false)}
    />
  );
}

/** Copies text. The clipboard API needs https or localhost; on plain http (the LAN) the old execCommand copy works. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {}
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {}
  ta.remove();
  return ok;
}
