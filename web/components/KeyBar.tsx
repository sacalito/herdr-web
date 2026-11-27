// Keys a phone keyboard lacks, for the focused terminal: Esc, Tab, Shift+Tab, Ctrl (sticky: tap it,
// then a letter), arrows. Shown on touch screens only. Buttons never take focus, so the phone
// keyboard stays open.
import { useEffect, useState } from "react";
import { liveTerminals } from "./Terminal.tsx";

/** Ctrl armed by the key bar: the next typed character becomes its control code. */
let ctrlArmed = false;
const listeners = new Set<() => void>();
function setCtrl(on: boolean) {
  ctrlArmed = on;
  for (const fn of listeners) fn();
}

/** Called by the terminal for what is typed: applies an armed Ctrl to one character. */
export function applyCtrl(data: string): string {
  if (!ctrlArmed || data.length !== 1) return data;
  setCtrl(false);
  const c = data.toUpperCase().charCodeAt(0);
  // Ctrl+@..Ctrl+_ (letters included), Ctrl+Space = NUL, Ctrl+? = DEL
  if (c >= 64 && c <= 95) return String.fromCharCode(c - 64);
  if (data === " ") return "\x00";
  if (data === "?") return "\x7f";
  return data;
}

function useCoarse() {
  const q = window.matchMedia("(pointer: coarse)");
  const [coarse, setCoarse] = useState(q.matches);
  useEffect(() => {
    const fn = () => setCoarse(q.matches);
    q.addEventListener("change", fn);
    return () => q.removeEventListener("change", fn);
  }, []);
  return coarse;
}

export function KeyBar({ pane }: { pane?: string }) {
  const coarse = useCoarse();
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  if (!coarse || !pane) return null;

  const send = (seq: string | ((app: boolean) => string)) => {
    const t = liveTerminals.get(pane);
    if (!t) return;
    // arrows follow the program's cursor mode, as a real keyboard's do
    t.input(typeof seq === "string" ? seq : seq(t.modes.applicationCursorKeysMode), true);
  };
  const arrow = (k: string) => (app: boolean) => `\x1b${app ? "O" : "["}${k}`;
  const keys: [string, () => void, boolean?][] = [
    ["Esc", () => send("\x1b")],
    ["Tab", () => send("\t")],
    ["⇧Tab", () => send("\x1b[Z")],
    ["Ctrl", () => setCtrl(!ctrlArmed), ctrlArmed],
    ["←", () => send(arrow("D"))],
    ["↑", () => send(arrow("A"))],
    ["↓", () => send(arrow("B"))],
    ["→", () => send(arrow("C"))],
  ];
  return (
    <div className="keybar">
      {keys.map(([label, act, on]) => (
        <button
          key={label}
          className={`key${on ? " on" : ""}`}
          // keep focus (and the phone keyboard) on the terminal
          onPointerDown={(e) => {
            e.preventDefault();
            act();
          }}
          onClick={(e) => e.preventDefault()}
          tabIndex={-1}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
