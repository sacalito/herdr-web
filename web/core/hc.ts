// Copied verbatim from herdr-app src/core/hc.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// One herdr-core connection (`hc connect` on the host) over a ByteTransport.
// Port of herdr-web server/hc/connection.ts, with the process replaced by a byte pipe.
//
// Protocol (generation 1): we send a plain JSON-RPC `hello` line asking for framed mode; hc answers
// with one line, then everything both ways is frames: [channel u32 LE][kind u8][len u32 LE][payload].
// Channel 0 carries JSON-RPC. `terminal.attach` and `events.subscribe` answer with a channel of their
// own for the stream. Flow control: hc stops sending on a stream channel once 256 KiB are
// unacknowledged, so every DATA frame received on a stream channel is answered with a CREDIT frame
// (u32 LE = bytes taken). Channel 0 needs no credit.
import type { ByteTransport } from "./contract";
import { Utf8Stream, concat, utf8Decode, utf8Encode } from "./bytes";

export const GENERATION = 1;
const HEADER = 9;
const MAX_PAYLOAD = 16 * 1024 * 1024;
export const TIMEOUT_MS = 15_000;
/** terminal.send: hc waits for a person's draft (up to 60 s) and ~3 s of quiet before it types; a silent link is checked after 5 s */
export const SUBMIT = { timeoutMs: 120_000, suspectMs: 5_000 };
/** junk the login may print before hc's hello answer (a chatty shell rc) */
const MAX_PREAMBLE = 64 * 1024;

export const FRAME = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3, FOCUS: 4, FACTS: 5 } as const;

export class HcError extends Error {
  constructor(
    readonly kind: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Everything done before a message is typed runs in here: the link failing then means nothing of it went out
 * ("unsent": it waits and goes by itself), never "it may have arrived". What hc itself refuses stays as it is.
 */
export async function unsent<T>(before: Promise<T>): Promise<T> {
  try {
    return await before;
  } catch (e) {
    if (e instanceof HcError && (e.kind === "timeout" || e.kind === "closed")) throw new HcError("unsent", e.message);
    throw e;
  }
}

export type ChannelHandlers = {
  onData: (payload: Uint8Array) => void;
  onClose: (reason: Record<string, unknown> | null) => void;
  /** hc's RESIZE before a repaint at another size (asked for with `resize_notifications`) */
  onResize?: (cols: number, rows: number) => void;
};

export type Channel = {
  id: number;
  write: (payload: Uint8Array | string) => void;
  resize: (cols: number, rows: number) => void;
  focus: (on: boolean) => void;
  close: () => void;
};

export type Hello = { version: string; core: { id: string; name: string }; methods: string[]; features: string[] };

type Timer = ReturnType<typeof setTimeout>;
type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: Timer; handlers?: ChannelHandlers; method: string };

export function frame(channel: number, kind: number, payload: Uint8Array | string): Uint8Array {
  const body = typeof payload === "string" ? utf8Encode(payload) : payload;
  const out = new Uint8Array(HEADER + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, channel, true);
  out[4] = kind;
  v.setUint32(5, body.length, true);
  out.set(body, HEADER);
  return out;
}

export function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

/**
 * Splits a byte stream into frames. Feed it chunks; it calls `onFrame` for every whole frame.
 * Chunks are kept in a list and joined once per frame (a big frame arriving in many small chunks
 * costs its size, not its size times the chunk count). Returns an error string when the stream is
 * broken (oversized frame).
 */
export class FrameReader {
  private chunks: Uint8Array[] = [];
  private total = 0;
  /** payload length of a header already read (-1: none) */
  private want = -1;
  private header: Uint8Array | null = null;
  constructor(private onFrame: (channel: number, kind: number, payload: Uint8Array) => void) {}

  /** Takes the first n bytes off the chunk list (one copy). */
  private take(n: number): Uint8Array {
    const first = this.chunks[0]!;
    let out: Uint8Array;
    if (first.length >= n) {
      out = first.slice(0, n);
      if (first.length === n) this.chunks.shift();
      else this.chunks[0] = first.subarray(n);
    } else {
      out = new Uint8Array(n);
      let at = 0;
      while (at < n) {
        const c = this.chunks[0]!;
        const k = Math.min(c.length, n - at);
        out.set(c.subarray(0, k), at);
        at += k;
        if (k === c.length) this.chunks.shift();
        else this.chunks[0] = c.subarray(k);
      }
    }
    this.total -= n;
    return out;
  }

  push(chunk: Uint8Array): string | null {
    if (chunk.length) {
      this.chunks.push(chunk);
      this.total += chunk.length;
    }
    for (;;) {
      if (this.want < 0) {
        if (this.total < HEADER) return null;
        this.header = this.take(HEADER);
        const len = new DataView(this.header.buffer, this.header.byteOffset, HEADER).getUint32(5, true);
        if (len > MAX_PAYLOAD) return "hc sent an oversized frame";
        this.want = len;
      }
      if (this.total < this.want) return null;
      const h = new DataView(this.header!.buffer, this.header!.byteOffset, HEADER);
      const payload = this.want ? this.take(this.want) : new Uint8Array(0);
      const channel = h.getUint32(0, true);
      const kind = this.header![4]!;
      this.want = -1;
      this.header = null;
      this.onFrame(channel, kind, payload);
    }
  }
}

/** Frames held for a channel whose call has not answered yet: at most this much per channel. */
const EARLY_MAX = 4 * 1024 * 1024;
/** closed channel ids remembered (their late frames are dropped) */
const CLOSED_KEEP = 512;

export class HcClient {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private channels = new Map<number, ChannelHandlers>();
  /** frames that arrive on a channel before its call's answer */
  private early = new Map<number, { kind: number; payload: Uint8Array }[]>();
  private earlyBytes = new Map<number, number>();
  /** channels closed (by us or hc): their late frames are dropped */
  private closedIds = new Set<number>();
  /** streaming calls that timed out: if hc answers later with a channel, it is closed at once */
  private abandoned = new Set<number>();
  /** ms epoch of the last bytes received (any channel) */
  lastRx = Date.now();
  /** called when a call times out: the link may be dead (the session checks it) */
  onSuspect: ((method: string) => void) | null = null;
  private dead = false;
  private framed = false;
  private preamble = new Uint8Array(0);
  private frames = new FrameReader((c, k, p) => this.onFrame(c, k, p));
  readonly ready: Promise<Hello>;
  readonly closed: Promise<string>;
  private onClosed!: (why: string) => void;
  private helloDone!: (h: Hello) => void;
  private helloTimer: Timer;

  constructor(private transport: ByteTransport) {
    this.closed = new Promise((r) => (this.onClosed = r));
    let fail!: (e: Error) => void;
    this.ready = new Promise<Hello>((res, rej) => {
      this.helloDone = res;
      fail = rej;
    });
    this.ready.catch(() => {});
    this.closed.then((why) => fail(new HcError("closed", why)));
    this.helloTimer = setTimeout(() => this.end("hc connect did not answer hello"), TIMEOUT_MS);
    transport.onData((b) => this.onBytes(b));
    transport.onClose((why) => this.end(why || "connection closed"));
    this.send(utf8Encode(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: GENERATION, framed: true } }) + "\n"));
  }

  get alive() {
    return !this.dead;
  }

  /**
   * One JSON-RPC call on channel 0. `suspectMs`: no answer yet and nothing at all received for this long = the link is
   * suspect now (onSuspect), not only when the call times out.
   */
  async call<T = any>(method: string, params: Record<string, unknown> = {}, opts: { timeoutMs?: number; suspectMs?: number; handlers?: ChannelHandlers } = {}): Promise<T> {
    await this.ready;
    if (this.dead) throw new HcError("closed", "hc connection is closed");
    const id = this.nextId++;
    const { suspectMs } = opts;
    const watch = suspectMs ? setInterval(() => Date.now() - this.lastRx >= suspectMs && this.onSuspect?.(method), suspectMs) : undefined;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (opts.handlers) this.abandoned.add(id);
        this.onSuspect?.(method);
        reject(new HcError("timeout", `hc ${method} timed out`));
      }, opts.timeoutMs ?? TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer, handlers: opts.handlers, method });
      this.send(frame(0, FRAME.DATA, JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    }).finally(() => clearInterval(watch));
  }

  /** A streaming call (`terminal.attach`, `events.subscribe`): its answer names a channel. */
  async open<T = any>(method: string, params: Record<string, unknown>, handlers: ChannelHandlers): Promise<{ result: T; channel: Channel }> {
    const result: any = await this.call(method, params, { handlers });
    const id = result.channel as number;
    const live = () => !this.dead && this.channels.has(id);
    return {
      result,
      channel: {
        id,
        write: (p) => {
          if (live()) this.send(frame(id, FRAME.DATA, p));
        },
        resize: (cols, rows) => {
          if (!live()) return;
          const g = new Uint8Array(4);
          const v = new DataView(g.buffer);
          v.setUint16(0, cols, true);
          v.setUint16(2, rows, true);
          this.send(frame(id, FRAME.RESIZE, g));
        },
        focus: (on) => {
          if (live()) this.send(frame(id, FRAME.FOCUS, new Uint8Array([on ? 1 : 0])));
        },
        close: () => {
          if (!live()) return;
          this.channels.delete(id);
          this.markClosed(id);
          this.send(frame(id, FRAME.CLOSE, new Uint8Array(0)));
        },
      },
    };
  }

  close() {
    this.end("closed by us");
  }

  /** True when hc answers a cheap call within `ms`. */
  async ping(ms = 3_000): Promise<boolean> {
    try {
      await this.call("server.status", {}, { timeoutMs: ms });
      return true;
    } catch {
      return false;
    }
  }

  private markClosed(id: number) {
    this.closedIds.add(id);
    if (this.closedIds.size > CLOSED_KEEP) this.closedIds.delete(this.closedIds.values().next().value!);
    this.early.delete(id);
    this.earlyBytes.delete(id);
  }

  private send(bytes: Uint8Array) {
    if (this.dead) return;
    try {
      this.transport.write(bytes);
    } catch (e: any) {
      this.end(`write failed: ${e?.message ?? e}`);
    }
  }

  private onBytes(chunk: Uint8Array) {
    if (this.dead) return;
    this.lastRx = Date.now();
    if (!this.framed) {
      // plain mode: lines until hc's answer to hello (id 0); anything else before it is login noise
      const all = this.preamble.length ? concat([this.preamble, chunk]) : chunk;
      let start = 0;
      for (;;) {
        const nl = all.indexOf(0x0a, start);
        if (nl < 0) break;
        const line = utf8Decode(all.subarray(start, nl)).trim();
        start = nl + 1;
        let msg: any = null;
        try {
          msg = line.startsWith("{") ? JSON.parse(line) : null;
        } catch {}
        if (!msg || msg.id !== 0) continue;
        clearTimeout(this.helloTimer);
        if (msg.error || msg.result?.generation !== GENERATION || msg.result?.framed !== true) {
          this.end(`hc refused hello: ${JSON.stringify(msg.error ?? msg.result)}`);
          return;
        }
        this.framed = true;
        this.preamble = new Uint8Array(0);
        const r = msg.result;
        this.helloDone({ version: r.version, core: r.core, methods: r.methods ?? [], features: r.features ?? [] });
        if (start < all.length) this.pushFrames(all.slice(start));
        return;
      }
      this.preamble = all.slice(start);
      if (this.preamble.length > MAX_PREAMBLE) this.end("no herdr-core answer: is the command right?");
      return;
    }
    this.pushFrames(chunk);
  }

  private pushFrames(chunk: Uint8Array) {
    const err = this.frames.push(chunk);
    if (err) this.end(err);
  }

  private onFrame(channel: number, kind: number, payload: Uint8Array) {
    if (channel === 0) {
      if (kind === FRAME.DATA) this.onMessage(payload);
      return;
    }
    const h = this.channels.get(channel);
    if (!h) {
      if (this.closedIds.has(channel)) return; // a closed stream's late frames
      const bytes = (this.earlyBytes.get(channel) ?? 0) + payload.length;
      if (bytes > EARLY_MAX) return;
      this.earlyBytes.set(channel, bytes);
      const list = this.early.get(channel) ?? [];
      list.push({ kind, payload });
      this.early.set(channel, list);
      return;
    }
    if (kind === FRAME.DATA) {
      // give back credit for what we took: hc holds a stream at 256 KiB unacknowledged
      this.send(frame(channel, FRAME.CREDIT, u32(payload.length)));
      h.onData(payload);
    } else if (kind === FRAME.CLOSE) {
      this.channels.delete(channel);
      this.markClosed(channel);
      let reason = null;
      try {
        reason = payload.length ? JSON.parse(utf8Decode(payload)) : null;
      } catch {}
      h.onClose(reason);
    } else if (kind === FRAME.RESIZE && h.onResize && payload.length >= 4) {
      const v = new DataView(payload.buffer, payload.byteOffset, payload.length);
      h.onResize(v.getUint16(0, true), v.getUint16(2, true));
    }
    // FACTS from hc, and RESIZE on a stream that did not ask for it: ignored
  }

  private onMessage(payload: Uint8Array) {
    let msg: any;
    try {
      msg = JSON.parse(utf8Decode(payload));
    } catch {
      return;
    }
    const call = typeof msg?.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!call) {
      // a streaming call we gave up on answered after all: close its channel, drop what it sent
      if (typeof msg?.id === "number" && this.abandoned.delete(msg.id) && typeof msg.result?.channel === "number") {
        const ch = msg.result.channel as number;
        this.markClosed(ch);
        this.send(frame(ch, FRAME.CLOSE, new Uint8Array(0)));
      }
      return; // notifications on channel 0: none used
    }
    this.pending.delete(msg.id);
    clearTimeout(call.timer);
    if (msg.error) {
      call.reject(new HcError(msg.error.data?.kind ?? "error", msg.error.message ?? `hc refused ${call.method}`));
      return;
    }
    const ch = msg.result?.channel;
    if (call.handlers && typeof ch === "number") {
      this.channels.set(ch, call.handlers);
      const held = this.early.get(ch) ?? [];
      this.early.delete(ch);
      this.earlyBytes.delete(ch);
      for (const f of held) this.onFrame(ch, f.kind, f.payload);
    }
    call.resolve(msg.result);
  }

  private end(why: string) {
    if (this.dead) return;
    this.dead = true;
    clearTimeout(this.helloTimer);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new HcError("closed", why));
    }
    this.pending.clear();
    for (const h of this.channels.values()) h.onClose({ reason: "connection_lost" });
    this.channels.clear();
    try {
      this.transport.close();
    } catch {}
    this.onClosed(why);
  }
}

/** Splits a stream of JSON lines (events.subscribe) into parsed objects. */
export class JsonLines {
  private text = new Utf8Stream();
  private partial = "";
  push(bytes: Uint8Array): any[] {
    this.partial += this.text.push(bytes);
    const out: any[] = [];
    let nl: number;
    while ((nl = this.partial.indexOf("\n")) >= 0) {
      const line = this.partial.slice(0, nl).trim();
      this.partial = this.partial.slice(nl + 1);
      if (!line) continue;
      try {
        out.push(JSON.parse(line));
      } catch {}
    }
    return out;
  }
}

/** Exec result helpers (stdout / stderr come back base64). */
export type ExecResult = { code: number | null; stdout: string; stderr: string; timed_out?: boolean; truncated?: boolean };
