// /hc: a raw byte pipe to `herdr-core connect` for the browser's own core session (web/chat/session.ts runs
// Sac Herd's src/core over it, copied into web/core/). One process per socket; binary WS messages go to its stdin,
// its stdout comes back as binary WS messages. Nothing is parsed here. Login: checked in index.ts fetch() like /ws.
// Process gone = socket closed (code 1011, reason); socket gone = process killed.
import type { ServerWebSocket } from "bun";
import { hcBin } from "./hc/connection.ts";

/** stop reading stdout while the browser has this much unsent; read again on drain */
const HIGH_WATER = 4 * 1024 * 1024;
/** a browser writing faster than hc reads: this much queued on stdin = the socket is closed */
const STDIN_MAX = 64 * 1024 * 1024;

export type HcData = {
  kind: "hc";
  proc?: Bun.Subprocess<"pipe", "pipe", "ignore">;
  /** resolves the stdout pump's wait for a drain */
  drained?: () => void;
  closed?: boolean;
  /** bytes written to stdin and not yet flushed */
  pending?: number;
};

export function hcOpen(ws: ServerWebSocket<HcData>) {
  const d = ws.data;
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  try {
    proc = Bun.spawn([hcBin(), "connect"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
  } catch (e) {
    return ws.close(1011, `herdr-core connect: ${e instanceof Error ? e.message : String(e)}`.slice(0, 120));
  }
  d.proc = proc;
  d.pending = 0;
  void pump(ws, proc);
  proc.exited.then((code) => {
    if (d.closed) return;
    d.closed = true;
    try {
      ws.close(1011, `herdr-core connect ended (${code})`);
    } catch {}
  });
}

/** stdout -> socket, waiting for a drain while the browser is behind. */
async function pump(ws: ServerWebSocket<HcData>, proc: Bun.Subprocess<"pipe", "pipe", "ignore">) {
  const d = ws.data;
  const reader = proc.stdout.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done || d.closed) break;
      if (!value?.length) continue;
      // -1 = queued (backpressure), 0 = dropped (socket closed), > 0 = sent
      const sent = ws.send(value);
      if (sent === 0) break;
      if (ws.getBufferedAmount() > HIGH_WATER) await new Promise<void>((r) => (d.drained = r));
    }
  } catch {
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

export function hcMessage(ws: ServerWebSocket<HcData>, msg: string | Buffer) {
  const d = ws.data;
  const proc = d.proc;
  if (!proc || d.closed) return;
  // binary only; a text frame is passed on as its bytes (the core never sends text)
  const bytes = typeof msg === "string" ? new TextEncoder().encode(msg) : msg;
  try {
    proc.stdin.write(bytes);
    d.pending = (d.pending ?? 0) + bytes.length;
    if (d.pending > STDIN_MAX) return hcClose(ws, "too much input queued");
    const f = proc.stdin.flush();
    if (f instanceof Promise) f.then(() => (d.pending = 0), () => {});
    else d.pending = 0;
  } catch {
    hcClose(ws, "herdr-core connect stdin closed");
  }
}

export function hcDrain(ws: ServerWebSocket<HcData>) {
  const r = ws.data.drained;
  ws.data.drained = undefined;
  r?.();
}

export function hcClose(ws: ServerWebSocket<HcData>, why?: string) {
  const d = ws.data;
  const first = !d.closed;
  d.closed = true;
  hcDrain(ws);
  try {
    d.proc?.stdin.end();
  } catch {}
  try {
    d.proc?.kill();
  } catch {}
  if (first && why) {
    try {
      ws.close(1011, why);
    } catch {}
  }
}
