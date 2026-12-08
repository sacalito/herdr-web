// One live terminal in a pane: xterm.js <-> /term WebSocket <-> herdr-core.
import { FitAddon } from "@xterm/addon-fit";
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal as XTerm } from "@xterm/xterm";
import { useEffect, useRef } from "react";
import { onThemeChange, terminalTheme } from "../theme.ts";
import { applyCtrl } from "./KeyBar.tsx";

const FONT = "'JetBrains Mono', ui-monospace, monospace";

/** Live terminals by address, so a pane can paste into its terminal (attachments). */
export const liveTerminals = new Map<string, XTerm>();

/** History lines replayed on attach; "Load more history" steps up one (the last = xterm's scrollback). */
const HISTORY_STEPS = [500, 2000, 5000, 10000];
const moreHistory = new Map<string, () => string>();
/** Pane header button: attach again with the next step of history; returns what to tell the user. */
export const loadMoreHistory = (address: string) => moreHistory.get(address)?.() ?? "Terminal not attached yet";

export function Terminal({ address, focused }: { address: string; focused: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<XTerm | null>(null);
  // read by a terminal that attaches later (it was hidden), so it gets the focus it has now
  const wantFocus = useRef(focused);
  wantFocus.current = focused;

  useEffect(() => {
    const el = box.current!;
    let gone = false;
    let ws: WebSocket | null = null;
    let retry: Timer | undefined;
    const enc = new TextEncoder();
    const t = new XTerm({
      fontFamily: FONT,
      // phones get more columns with a smaller font
      fontSize: window.innerWidth < 760 ? 12 : 14,
      fontWeight: 500,
      fontWeightBold: 700,
      lineHeight: 1,
      scrollback: HISTORY_STEPS.at(-1)!,
      theme: terminalTheme(),
      allowProposedApi: true,
      macOptionIsMeta: false,
    });
    term.current = t;
    liveTerminals.set(address, t);
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.loadAddon(new WebLinksAddon());
    t.loadAddon(new UnicodeGraphemesAddon());
    t.unicode.activeVersion = "15-graphemes";

    const send = (data: string | object) => {
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(typeof data === "string" ? enc.encode(data) : JSON.stringify(data));
    };
    t.onData((d) => send(applyCtrl(d)));
    // Ctrl+V / Ctrl+Shift+V: the browser's paste (text, or a screenshot the pane sends as a file)
    // Shift+Enter: a new line, not Enter. Sends ESC CR (Alt+Enter), which Claude Code and Codex read as a new line
    t.attachCustomKeyEventHandler((e) => {
      if (e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && e.key === "Enter") {
        if (e.type === "keydown") send("\x1b\r");
        return false;
      }
      return !(e.type === "keydown" && e.ctrlKey && !e.altKey && e.key.toLowerCase() === "v");
    });
    // copy on select, as the Herdr app does
    t.onSelectionChange(() => {
      const text = t.getSelection();
      if (text) navigator.clipboard?.writeText(text).catch(() => {});
    });
    t.onBinary((d) => ws?.readyState === WebSocket.OPEN && ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0))));

    // The history replay is drawn hidden: shown (at the bottom, or where the reader was) once the output
    // pauses for 120 ms, at most 2 s after attaching. Without this, every attach scrolled from top to bottom.
    let step = 0;
    let loading = false;
    let keep: number | null = null; // after "Load more history": lines from the bottom to keep in view
    let quiet: Timer | undefined;
    let cap: Timer | undefined;
    const show = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      if (!loading || gone) return;
      loading = false;
      if (keep === null) t.scrollToBottom();
      else t.scrollToLine(Math.max(0, t.buffer.active.length - keep));
      keep = null;
      el.classList.remove("loading");
    };
    const settle = () => {
      clearTimeout(quiet);
      quiet = setTimeout(show, 120);
    };

    // Another viewer's size. Bigger than this pane = its bottom rows (Codex's input box) would be cut off: keep the
    // pane's own size instead, and when this pane is the one being used, take the terminal back (hc then sizes it
    // to this attach, the last resize sent).
    const follow = (c: number, r: number) => {
      const room = el.clientWidth && el.clientHeight ? fit.proposeDimensions() : undefined;
      if (room && (c > room.cols || r > room.rows)) {
        fit.fit();
        if (document.activeElement === t.textarea && document.hasFocus() && document.visibilityState === "visible")
          send({ focus: true });
        return;
      }
      if (c !== t.cols || r !== t.rows) t.resize(c, r);
    };

    // ?preview (screenshots, tests): draw the page without attaching, so real terminals keep their size
    const preview = new URLSearchParams(location.search).has("preview");
    const connect = () => {
      if (preview) return void t.write("\x1b[2m(preview: not attached)\x1b[0m");
      loading = true;
      el.classList.add("loading");
      settle();
      clearTimeout(cap);
      cap = setTimeout(show, 2000);
      const th = terminalTheme();
      const q = new URLSearchParams({ t: address, cols: String(t.cols), rows: String(t.rows), h: String(HISTORY_STEPS[step]), fg: th.foreground!, bg: th.background! });
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/term?${q}`);
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        if (document.activeElement === t.textarea) send({ focus: true });
      };
      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          // the terminal's size now: another viewer (Herdr app, phone, another browser) may be the active one,
          // and the program draws for its size. Draw at that size too; focusing or typing here takes it back.
          let m: { size?: [number, number] };
          try {
            m = JSON.parse(e.data);
          } catch {
            return;
          }
          const [c, r] = m.size ?? [0, 0];
          // after the output already queued (it was drawn at the old size), before what comes next
          if (c > 0 && r > 0) t.write("", () => follow(c, r));
          return;
        }
        t.write(new Uint8Array(e.data as ArrayBuffer), loading ? settle : undefined);
      };
      ws.onclose = (e) => {
        if (gone) return;
        if (e.reason.startsWith("exit")) {
          t.write(`\r\n\x1b[2m[${e.reason}]\x1b[0m\r\n`);
          return;
        }
        // a dropped line or a restarted server: attach again (hc replays the history)
        retry = setTimeout(connect, 1500);
      };
    };
    const more = () => {
      if (!ws || ws.readyState !== WebSocket.OPEN) return "Terminal not attached yet";
      if (step >= HISTORY_STEPS.length - 1) return `All ${HISTORY_STEPS[step]!.toLocaleString()} lines already loaded`;
      step++;
      const b = t.buffer.active;
      keep = b.length - b.viewportY;
      ws.onclose = null;
      ws.close();
      connect();
      return `Loading ${HISTORY_STEPS[step]!.toLocaleString()} lines of history`;
    };
    moreHistory.set(address, more);

    // measure with the real font, then size to the pane and attach; a hidden pane waits until it shows,
    // so it never attaches at a made-up size
    let fontReady = false;
    const start = () => {
      if (gone || t.element || !fontReady || !el.clientWidth || !el.clientHeight) return;
      t.open(el);
      fit.fit();
      connect();
      if (wantFocus.current) t.focus();
    };
    document.fonts.load(`500 ${t.options.fontSize}px ${FONT}`).finally(() => ((fontReady = true), start()));

    const ro = new ResizeObserver(() => {
      if (!t.element) return start();
      // a hidden (background) tab has no size: keep the last one until it shows again
      if (!el.clientWidth || !el.clientHeight) return;
      const before = `${t.cols}x${t.rows}`;
      fit.fit();
      if (`${t.cols}x${t.rows}` !== before) send({ resize: [t.cols, t.rows] });
    });
    ro.observe(el);
    const offTheme = onThemeChange(() => (t.options.theme = terminalTheme()));
    const onFocus = () => send({ focus: true });
    const onBlur = () => send({ focus: false });
    el.addEventListener("focusin", onFocus);
    el.addEventListener("focusout", onBlur);

    return () => {
      gone = true;
      offTheme();
      clearTimeout(retry);
      clearTimeout(quiet);
      clearTimeout(cap);
      if (moreHistory.get(address) === more) moreHistory.delete(address);
      ro.disconnect();
      el.removeEventListener("focusin", onFocus);
      el.removeEventListener("focusout", onBlur);
      ws?.close();
      if (liveTerminals.get(address) === t) liveTerminals.delete(address);
      t.dispose();
      term.current = null;
    };
  }, [address]);

  useEffect(() => {
    if (focused) term.current?.focus();
  }, [focused]);

  return <div className="term" ref={box} />;
}
