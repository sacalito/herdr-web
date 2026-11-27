// Structure changes (new, rename, move, swap, close): POST /api/do, written by the server into each
// machine's `herdr-app` document. The world updates by itself once it is written.
import { useEffect, useState } from "react";

const listeners = new Set<(msg: string | null) => void>();
let timer: Timer | undefined;

function toast(msg: string | null) {
  for (const fn of listeners) fn(msg);
  clearTimeout(timer);
  if (msg) timer = setTimeout(() => toast(null), 5000);
}

/** The latest error from a command, cleared after 5 s. */
export function useToast() {
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    listeners.add(setMsg);
    return () => void listeners.delete(setMsg);
  }, []);
  return msg;
}

/** Runs a Herdr app command; returns what it made ({ space, tab, terminal }), or null on error (shown as a toast). */
export async function herdrDo(command: string, args: Record<string, unknown>): Promise<Record<string, string> | null> {
  try {
    const r = await fetch("/api/do", { method: "POST", body: JSON.stringify({ command, args }) });
    const j = await r.json();
    if (!r.ok) {
      toast(`${command}: ${j.error ?? r.status}`);
      return null;
    }
    return j.made ?? {};
  } catch (e: any) {
    toast(`${command}: ${e.message}`);
    return null;
  }
}

export { toast };
