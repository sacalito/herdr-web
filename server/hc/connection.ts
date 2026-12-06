// One connection to herdr-core (`hc`) through `hc connect`, in framed mode.
// Protocol (generation 1): a plain JSON-RPC `hello` line switches to frames of
// [channel u32 LE][kind u8][len u32 LE][payload]. Channel 0 carries JSON-RPC both ways;
// `terminal.attach` and `events.subscribe` answer with a channel of their own for the stream.
// Modeled on Ovis server/herdr-core/connection.ts (MIT, devswha), cut down to what we use.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const GENERATION = 1;
const HEADER = 9;
const MAX_PAYLOAD = 16 * 1024 * 1024;
const TIMEOUT_MS = 10_000;

export const FRAME = { DATA: 0, CREDIT: 1, CLOSE: 2, RESIZE: 3, FOCUS: 4, FACTS: 5 } as const;

export class HcError extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}

export type ChannelHandlers = {
  onData: (payload: Uint8Array) => void;
  onClose: (reason: Record<string, unknown> | null) => void;
  /** hc's RESIZE (attach with `resize_notifications`): the terminal's new size, sent before the repaint at that size */
  onResize?: (cols: number, rows: number) => void;
};

export type Channel = {
  id: number;
  write: (payload: Uint8Array | string) => void;
  resize: (cols: number, rows: number) => void;
  focus: (on: boolean) => void;
  close: () => void;
};

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void; timer: Timer; handlers?: ChannelHandlers };

/** herdr-core binary: HC_BIN, else ~/.local/bin/herdr-core, else `herdr-core` on PATH. */
export function hcBin(): string {
  if (process.env.HC_BIN) return process.env.HC_BIN;
  const local = join(homedir(), ".local", "bin", "herdr-core");
  return existsSync(local) ? local : "herdr-core";
}

function frame(channel: number, kind: number, payload: Uint8Array | string): Uint8Array {
  const body = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
  const out = new Uint8Array(HEADER + body.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, channel, true);
  out[4] = kind;
  v.setUint32(5, body.length, true);
  out.set(body, HEADER);
  return out;
}

function u32(n: number) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

export class HcConnection {
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private channels = new Map<number, ChannelHandlers>();
  /** frames that arrive on a channel before its call's answer */
  private early = new Map<number, { kind: number; payload: Uint8Array }[]>();
  private dead = false;
  readonly ready: Promise<{ version: string; core: { id: string; name: string } }>;
  readonly closed: Promise<string>;
  private onClosed!: (why: string) => void;

  constructor(bin = hcBin()) {
    this.closed = new Promise((r) => (this.onClosed = r));
    this.proc = Bun.spawn([bin, "connect"], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
    const { promise, resolve, reject } = Promise.withResolvers<any>();
    this.ready = promise;
    this.ready.catch(() => {});
    const timer = setTimeout(() => this.end("hc connect did not answer hello"), TIMEOUT_MS);
    this.closed.then((why) => reject(new HcError("closed", why)));
    this.read(resolve, timer);
    this.proc.exited.then(() => this.end("hc connect ended"));
    this.send(new TextEncoder().encode(JSON.stringify({ jsonrpc: "2.0", id: 0, method: "hello", params: { generation: GENERATION, framed: true } }) + "\n"));
  }

  get alive() {
    return !this.dead;
  }

  /** One JSON-RPC call on channel 0. */
  async call<T = any>(method: string, params: Record<string, unknown> = {}, handlers?: ChannelHandlers, timeoutMs = TIMEOUT_MS): Promise<T> {
    await this.ready;
    if (this.dead) throw new HcError("closed", "hc connection is closed");
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HcError("timeout", `hc ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, handlers });
      this.send(frame(0, FRAME.DATA, JSON.stringify({ jsonrpc: "2.0", id, method, params })));
    });
  }

  /** A streaming call (`terminal.attach`, `events.subscribe`): its answer names a channel. */
  async open<T = any>(method: string, params: Record<string, unknown>, handlers: ChannelHandlers): Promise<{ result: T; channel: Channel }> {
    const result: any = await this.call(method, params, handlers);
    const id = result.channel as number;
    const live = () => !this.dead && this.channels.has(id);
    return {
      result,
      channel: {
        id,
        write: (p) => live() && this.send(frame(id, FRAME.DATA, p)),
        resize: (cols, rows) => {
          if (!live()) return;
          const g = new Uint8Array(4);
          const v = new DataView(g.buffer);
          v.setUint16(0, cols, true);
          v.setUint16(2, rows, true);
          this.send(frame(id, FRAME.RESIZE, g));
        },
        focus: (on) => live() && this.send(frame(id, FRAME.FOCUS, new Uint8Array([on ? 1 : 0]))),
        close: () => {
          if (!live()) return;
          this.channels.delete(id);
          this.send(frame(id, FRAME.CLOSE, new Uint8Array(0)));
        },
      },
    };
  }

  close() {
    this.end("closed by us");
  }

  private send(bytes: Uint8Array) {
    if (this.dead) return;
    try {
      this.proc.stdin.write(bytes);
      this.proc.stdin.flush();
    } catch {
      this.end("hc connect stdin failed");
    }
  }

  private async read(helloDone: (v: any) => void, helloTimer: Timer) {
    const reader = this.proc.stdout.getReader();
    let plain = "";
    let framed = false;
    let buf = new Uint8Array(0);
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = value;
        if (!framed) {
          const nl = chunk.indexOf(0x0a);
          plain += new TextDecoder().decode(nl === -1 ? chunk : chunk.subarray(0, nl));
          if (nl === -1) continue;
          framed = true;
          clearTimeout(helloTimer);
          const msg = JSON.parse(plain);
          if (msg.error || msg.result?.generation !== GENERATION || msg.result?.framed !== true) {
            this.end(`hc refused hello: ${JSON.stringify(msg.error ?? msg.result)}`);
            return;
          }
          helloDone({ version: msg.result.version, core: msg.result.core });
          chunk = chunk.subarray(nl + 1);
        }
        const joined = new Uint8Array(buf.length + chunk.length);
        joined.set(buf);
        joined.set(chunk, buf.length);
        let off = 0;
        while (joined.length - off >= HEADER) {
          const v = new DataView(joined.buffer, joined.byteOffset + off, HEADER);
          const len = v.getUint32(5, true);
          if (len > MAX_PAYLOAD) return this.end("hc sent an oversized frame");
          if (joined.length - off < HEADER + len) break;
          const payload = joined.slice(off + HEADER, off + HEADER + len);
          this.onFrame(v.getUint32(0, true), joined[off + 4]!, payload);
          off += HEADER + len;
        }
        buf = joined.slice(off);
      }
    } catch {}
    this.end("hc connect ended");
  }

  private onFrame(channel: number, kind: number, payload: Uint8Array) {
    if (channel === 0) {
      if (kind === FRAME.DATA) this.onMessage(payload);
      return;
    }
    const h = this.channels.get(channel);
    if (!h) {
      const list = this.early.get(channel) ?? [];
      list.push({ kind, payload });
      this.early.set(channel, list);
      return;
    }
    if (kind === FRAME.DATA) {
      // give back credit for what we took: hc holds a stream at 256 KiB unacknowledged
      this.send(frame(channel, FRAME.CREDIT, u32(payload.length)));
      h.onData(payload);
    } else if (kind === FRAME.RESIZE) {
      if (payload.length < 4) return;
      const v = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      h.onResize?.(v.getUint16(0, true), v.getUint16(2, true));
    } else if (kind === FRAME.CLOSE) {
      this.channels.delete(channel);
      let reason = null;
      try {
        reason = payload.length ? JSON.parse(new TextDecoder().decode(payload)) : null;
      } catch {}
      h.onClose(reason);
    }
  }

  private onMessage(payload: Uint8Array) {
    let msg: any;
    try {
      msg = JSON.parse(new TextDecoder().decode(payload));
    } catch {
      return;
    }
    const call = typeof msg?.id === "number" ? this.pending.get(msg.id) : undefined;
    if (!call) return;
    this.pending.delete(msg.id);
    clearTimeout(call.timer);
    if (msg.error) {
      call.reject(new HcError(msg.error.data?.kind ?? "error", msg.error.message ?? "hc refused the call"));
      return;
    }
    const ch = msg.result?.channel;
    if (call.handlers && typeof ch === "number") {
      this.channels.set(ch, call.handlers);
      for (const f of this.early.get(ch) ?? []) this.onFrame(ch, f.kind, f.payload);
      this.early.delete(ch);
    }
    call.resolve(msg.result);
  }

  private end(why: string) {
    if (this.dead) return;
    this.dead = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new HcError("closed", why));
    }
    this.pending.clear();
    for (const h of this.channels.values()) h.onClose({ reason: "connection_lost" });
    this.channels.clear();
    try {
      this.proc.kill();
    } catch {}
    this.onClosed(why);
  }
}
