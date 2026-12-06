// A live terminal for one browser pane: WebSocket <-> herdr-core `terminal.attach`.
// Browser -> server: binary = keystrokes, text = JSON control ({resize:[cols,rows]} | {focus:bool}).
// Server -> browser: binary = the terminal's output, text = JSON {size:[cols,rows]} (the terminal's size now).
// hc shares the terminal with every other viewer (the Herdr app included); the active viewer
// (last focused/typing) sets its size. Details follow Ovis attach-session.ts (MIT).
import type { ServerWebSocket } from "bun";
import type { Channel } from "./hc/connection.ts";
import type { Herdr } from "./herdr.ts";

/** Scrollback hc replays first on attach (main screen only): the browser asks (`h`), default 500, at most 10000. */
const HISTORY_DEFAULT = 500;
const HISTORY_MAX = 10000;
/** Wipes the viewer's old screen and scrollback before hc's replay, so a re-attach shows it once. */
const CLEAR_HISTORY = "\x1b[?1049l\x1b[3J\x1b[H\x1b[2J";
/** Focus in/out reports from xterm.js: they become hc FOCUS frames, never program input. */
const FOCUS_REPORT = /\x1b\[[IO]/g;

export type TermData = {
  kind: "term";
  terminal: string;
  cols: number;
  rows: number;
  history?: number;
  fg?: string;
  bg?: string;
  /** the interactive channel: keys, resize, focus */
  channel?: Channel;
  /** the watch-only channel the screen comes from, when hc sends it size changes */
  watch?: Channel;
  closed?: boolean;
};

/**
 * hc gives the terminal the size of its active viewer (last focused/typing: the Herdr app, the phone, another
 * browser) and tells only watch-only viewers when it changes. So the screen comes from a watch-only attach with
 * `resize_notifications` (its RESIZE comes before the repaint at that size, sent on as text `{size:[cols,rows]}`),
 * and keys, resize and focus go on a normal attach whose output is dropped. Without notifications on the whole
 * path (an old hc), the normal attach's output is used, as before.
 */
export function termOpen(ws: ServerWebSocket<TermData>, herdr: Herdr) {
  const d = ws.data;
  const hc = herdr.connection;
  if (!hc) return ws.close(1011, "herdr-core not connected");
  const params = {
    terminal: d.terminal,
    cols: d.cols,
    rows: d.rows,
    history: Math.min(HISTORY_MAX, Math.max(0, Math.floor(d.history ?? HISTORY_DEFAULT))),
    // what hc answers when the program asks for the viewer's colors
    display: { ...(d.fg ? { fg: d.fg } : {}), ...(d.bg ? { bg: d.bg } : {}) },
  };
  let first = true;
  const paint = (bytes: Uint8Array) => {
    if (first) {
      first = false;
      ws.send(new TextEncoder().encode(CLEAR_HISTORY));
    }
    ws.send(bytes);
  };
  const ended = (reason: Record<string, unknown> | null) => {
    if (d.closed) return;
    d.closed = true;
    d.channel?.close();
    d.watch?.close();
    const code = typeof reason?.exit_code === "number" ? reason.exit_code : null;
    ws.close(1000, code === null ? "detached" : `exit ${code}`);
  };
  const fail = (e: Error) => {
    if (d.closed) return;
    d.closed = true;
    d.channel?.close();
    d.watch?.close();
    ws.close(1011, String(e.message).slice(0, 120));
  };
  // frames arrive before the answer says whether hc notifies sizes: held until then
  let watching: boolean | null = null;
  const held: (Uint8Array | [number, number])[] = [];
  const watchOut = (x: Uint8Array | [number, number]) => {
    if (watching === null) return void held.push(x);
    if (!watching || d.closed) return;
    if (x instanceof Uint8Array) paint(x);
    else ws.send(JSON.stringify({ size: x }));
  };
  const attach = (forward: boolean) =>
    hc.open("terminal.attach", params, { onData: (b) => forward && paint(b), onClose: ended }).then(({ channel }) => {
      if (d.closed) return channel.close();
      d.channel = channel;
    });
  hc.open(
    "terminal.attach",
    { ...params, observe: true, resize_notifications: true },
    { onData: (b) => watchOut(b), onResize: (c, r) => watchOut([c, r]), onClose: ended },
  ).then(
    ({ result, channel }) => {
      if (d.closed) return channel.close();
      watching = result?.resize_notifications === true;
      if (!watching) {
        channel.close();
        return attach(true).catch(fail);
      }
      d.watch = channel;
      for (const x of held.splice(0)) watchOut(x);
      return attach(false).catch(fail);
    },
    fail,
  );
}

export function termMessage(ws: ServerWebSocket<TermData>, msg: string | Buffer) {
  const ch = ws.data.channel;
  if (!ch) return;
  if (typeof msg === "string") {
    let c: { resize?: [number, number]; focus?: boolean };
    try {
      c = JSON.parse(msg);
    } catch {
      return;
    }
    if (c.resize) {
      const [cols, rows] = c.resize;
      if (cols > 0 && rows > 0 && (cols !== ws.data.cols || rows !== ws.data.rows)) {
        ws.data.cols = cols;
        ws.data.rows = rows;
        ch.resize(cols, rows);
      }
    }
    if (typeof c.focus === "boolean") ch.focus(c.focus);
    return;
  }
  const text = new TextDecoder().decode(msg);
  const rest = text.replace(FOCUS_REPORT, (m) => {
    ch.focus(m === "\x1b[I");
    return "";
  });
  if (rest) ch.write(rest);
}

export function termClose(ws: ServerWebSocket<TermData>) {
  ws.data.closed = true;
  ws.data.channel?.close();
  ws.data.watch?.close();
}
