// The browser's own herdr-core session for chat mode: Sac Herd's core (web/core, copied from herdr-app src/core)
// running over the server's /hc WebSocket (server/hc-bridge.ts: a byte pipe to `herdr-core connect`).
// herdr-web's world (/ws, web/state.ts) stays the source for the sidebar, tabs and panes; this session gives the
// chat feeds, send / keys / interrupt, typeInto, sessions + resume, search, commands, put, startAgent, markSeen.
//
// ONE session per browser tab, a MODULE SINGLETON (no provider needed):
//   startCoreSession()  boots it once (web/main.tsx calls it when signed in); later calls get the same promise.
//   getCoreSession()    the session, or null while booting.
//   useCoreSession()    React hook: the session (null while booting), re-renders once it is there.
//   useCoreWorld()      the core session's World (re-renders on change); useCoreState() its connection state.
// `?mock` in the URL = herdr-app's demo session (web/core/mock.ts, fake agents, nothing talks to a host).
//
// Instant start, like the app (src/ui/wiring.ts, session-context.tsx, snapshots.ts, chat-copies.ts):
// - chat copies: IndexedDB `herdr-web-chats` (./chat-copies.ts), read fully into memory BEFORE createSession
//   (the core's ChatStore is synchronous), written in the background;
// - the session snapshot (world + agents' last messages): same db, painted at once on the next load, saved 4 s
//   after a change and on pagehide / visibilitychange=hidden (session.flush() too);
// - session.wake() on focus / online / visibilitychange=visible (a dead link redials at once), and the outbox goes on.
import { useSyncExternalStore } from "react";
import { Terminal } from "@xterm/headless";
import { createSession } from "../core";
import type { ByteTransport, Connect, ConnectResult, HerdrSession, Profile, ProfileSecrets, SessionState, World } from "../core/contract";
import { setHeadless } from "../core/screen";
import { loadChatCopies, readSnapshot, writeSnapshot, type BrowserChatStore } from "./chat-copies";
import { WEB_PROFILE_ID } from "./key";
import { resumeOutbox } from "./store";

/** Save a snapshot this long after the last change. */
const SNAPSHOT_DEBOUNCE_MS = 4_000;

/** Not used to reach anything: the browser has no SSH; /hc on this origin is the way in. */
export const WEB_PROFILE: Profile = { id: WEB_PROFILE_ID, name: "web", host: "", port: 0, user: "", command: "herdr-core connect", transport: "ssh" };
const NO_SECRETS: ProfileSecrets = { privateKey: "" };

/** `?mock` = the demo session. */
export const isMock = typeof location !== "undefined" && new URLSearchParams(location.search).has("mock");

const hcUrl = () => {
  const u = new URL("/hc", location.href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.search = "";
  u.hash = "";
  return u.toString();
};

/**
 * The core's Connect: a WebSocket to /hc on this origin, binary both ways. Resolves once open; a close before
 * that rejects (the core retries with backoff). A close = onClose(reason): never "auth:" / "hostkey:" (those
 * stop the core for good), so a lost login or a restarted server is just retried.
 */
export const connectWeb: Connect = () =>
  new Promise<ConnectResult>((resolve, reject) => {
    const ws = new WebSocket(hcUrl());
    ws.binaryType = "arraybuffer";
    let opened = false;
    let ended: string | null = null;
    let onData: ((b: Uint8Array) => void) | null = null;
    let onClose: ((reason: string) => void) | null = null;
    const early: Uint8Array[] = [];
    const transport: ByteTransport = {
      write(bytes) {
        if (ws.readyState === WebSocket.OPEN) ws.send(bytes as Uint8Array<ArrayBuffer>);
      },
      onData(cb) {
        onData = cb;
        for (const b of early.splice(0)) cb(b);
      },
      onClose(cb) {
        onClose = cb;
        if (ended !== null) cb(ended);
      },
      close() {
        try {
          ws.close(1000, "closed");
        } catch {}
      },
    };
    ws.onopen = () => {
      opened = true;
      resolve({ transport, hostKey: "web" });
    };
    ws.onmessage = (e) => {
      const b = e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : new TextEncoder().encode(String(e.data));
      if (onData) onData(b);
      else early.push(b);
    };
    ws.onerror = () => {}; // a close always follows
    ws.onclose = (e) => {
      if (ended !== null) return;
      ended = `link closed (${e.code}${e.reason ? `: ${e.reason}` : ""})`;
      if (!opened) return reject(new Error(`could not open /hc (${e.code})`));
      onClose?.(ended);
    };
  });

let session: HerdrSession | null = null;
let booting: Promise<HerdrSession> | null = null;
let store: BrowserChatStore | null = null;
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};

/** Boots the tab's core session once; every later call returns the same promise. */
export function startCoreSession(): Promise<HerdrSession> {
  return (booting ??= boot());
}

async function boot(): Promise<HerdrSession> {
  if (isMock) {
    const { createMockSession } = await import("../core/mock");
    session = createMockSession();
    emit();
    return session;
  }
  // the live screen copy (src/core/screen.ts) uses @xterm/headless: handed over here, no require() in a browser
  setHeadless(Terminal as unknown as Parameters<typeof setHeadless>[0]);
  const [chatStore, snapshot] = await Promise.all([loadChatCopies(), readSnapshot(WEB_PROFILE_ID)]);
  store = chatStore;
  const s = createSession(WEB_PROFILE, NO_SECRETS, connectWeb, { snapshot, chatStore });
  session = s;
  resumeOutbox(WEB_PROFILE_ID, s);
  keepUp(s);
  emit();
  return s;
}

function saveSnapshot(s: HerdrSession) {
  // the chats' copies: whatever the link is doing
  try {
    s.flush?.();
  } catch {}
  store?.flush();
  // only what a live connection showed: a half-built or lost world must not replace a good one
  if (s.state.kind !== "connected" || !s.world.connected) return;
  try {
    writeSnapshot(WEB_PROFILE_ID, s.snapshot());
  } catch {}
}

/** Snapshot 4 s after changes and when the tab is left; wake() when it comes back. */
function keepUp(s: HerdrSession) {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const now = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    saveSnapshot(s);
  };
  s.subscribe(() => {
    if (timer) return;
    timer = setTimeout(now, SNAPSHOT_DEBOUNCE_MS);
  });
  const wake = () => {
    s.wake();
    // what may have arrived before the tab was left is looked for now
    resumeOutbox(WEB_PROFILE_ID, s);
  };
  window.addEventListener("pagehide", now);
  window.addEventListener("focus", wake);
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", () => (document.visibilityState === "hidden" ? now() : wake()));
}

/** The tab's core session, or null while it boots. */
export const getCoreSession = () => session;

const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

/** The tab's core session (null while it boots). Re-renders once when it is there, not on its changes. */
export function useCoreSession(): HerdrSession | null {
  return useSyncExternalStore(subscribe, getCoreSession, getCoreSession);
}

const EMPTY_WORLD: World = { machines: [], spaces: [], agents: [], panes: [], connected: false };
const CONNECTING: SessionState = { kind: "connecting" };
const noSub = () => () => {};

/** The core session's World, re-rendering on every change. */
export function useCoreWorld(): World {
  const s = useCoreSession();
  return useSyncExternalStore(s ? (fn) => s.subscribe(fn) : noSub, () => s?.world ?? EMPTY_WORLD, () => EMPTY_WORLD);
}

/** The core session's connection state, re-rendering on every change. */
export function useCoreState(): SessionState {
  const s = useCoreSession();
  return useSyncExternalStore(s ? (fn) => s.subscribe(fn) : noSub, () => s?.state ?? CONNECTING, () => CONNECTING);
}
