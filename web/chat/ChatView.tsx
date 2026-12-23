// Ported from herdr-app src/ui/chat/ChatView.tsx at the 2026-12-22 send-now change (same export and props), DOM version.
// The chat with one agent, like a chat app: its transcript (ChatFeed), newest at the bottom.
// It follows new output while you are at the bottom and stays put when you scroll up ("jump to latest" brings
// you back); older messages load when you reach the top; a blocked agent's question sits above the message box.
//
// herdr-web: a plain scroll div (not inverted). Rows are memoized (a feed tick redraws only the rows whose message
// changed); only the last RENDER_FIRST rows are in the DOM at first, more are revealed as you scroll up, then
// older messages are read from the transcript (feed.loadEarlier). Stuck to the bottom = a ResizeObserver keeps it
// there while content grows (streaming, images, an opened tool row). Desktop extras: Ctrl/Cmd+F opens the
// in-chat search while the chat has focus; message actions also on right-click; the column is centered at
// MAX_WIDTH. ImageViewer and SelectText are mounted here like in the app and drawn once for the whole page (the
// first mounted ChatView, in a portal). Styles: ./chatview.css.
import { ArrowDown, ChevronDown, ChevronUp, MessagesSquare, Search, SquareTerminal, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { Agent, ChatActivity, ChatFeed, ChatMessage, HerdrSession } from "../core/contract";
import { clearRunning, closeResume, useResumeRequest, useRunning } from "./commands";
import { Composer } from "./Composer";
import { ChatContext, machineOf, useChat, useChatKey, type ChatCtx } from "./context";
import { duration, useNow } from "./format";
import * as haptics from "./haptics";
import { ImageViewer } from "./ImageViewer";
import { Button, IconButton, Spinner, Tap } from "./kit";
import { splitKey } from "./key";
import { Markdown } from "./Markdown";
import { Message, OutBubble } from "./Message";
import { MetaBar } from "./MetaBar";
import { toast } from "./overlay";
import { PromptCard } from "./PromptCard";
import { ResumeSheet } from "./ResumeSheet";
import { SelectText } from "./SelectText";
import { dropOut, reconcile, resumeOutbox, retryOut, setSearching, useOutbox, useSearching, type Out } from "./store";
import { MAX_WIDTH } from "./theme";
import { TodoStrip } from "./TodoStrip";
import "./chatview.css";

/** The feed's messages / prompt / available, re-read on every change. */
function useFeed(feed: ChatFeed) {
  const version = useRef(0);
  const v = useSyncExternalStore(
    useCallback((fn: () => void) => feed.subscribe(() => (version.current++, fn())), [feed]),
    () => version.current,
    () => 0,
  );
  return useMemo(() => ({ messages: feed.messages, prompt: feed.prompt, available: feed.available, loading: feed.loading, backfilling: !!feed.backfilling, activity: feed.activity, meta: feed.meta, todos: feed.todos, partial: feed.partial, readError: feed.readError ?? null }), [feed, v]); // eslint-disable-line react-hooks/exhaustive-deps
}

/** Claude Code's own spinner: its glyphs, back and forth, in its orange (as its terminal draws them) */
const CLAUDE_ORANGE = "#D77757";
const SPINNER = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

/**
 * The live line under the conversation while the agent works, drawn like Claude Code's own: the spinner glyph,
 * the verb from its screen ("Channeling…") in its orange, then (time · tokens) dimmed; the running tool under it.
 * No activity read yet = "Working…" with the time since the turn began. Codex: same line in the working color.
 */
function Working({ activity, since, claude }: { activity: ChatActivity | null; since: number; claude: boolean }) {
  const now = useNow(1000);
  const [frame, setFrame] = useState(0);
  useEffect(() => {
    const id = setInterval(() => setFrame((f) => (f + 1) % SPINNER.length), 120);
    return () => clearInterval(id);
  }, []);
  const color = claude ? CLAUDE_ORANGE : "var(--working)";
  const secs = Math.max(0, Math.floor((now - since) / 1000));
  const elapsed = activity?.elapsed ?? (since > 0 ? (secs < 60 ? `${secs}s` : duration(now - since)) : "");
  const meta = [elapsed, activity?.detail].filter(Boolean).join(" · ");
  return (
    <div className="chat-working" aria-label={`Working. ${activity?.line ?? ""} ${meta}`}>
      <div className="chat-working-row">
        <span className="chat-working-glyph" style={{ color }}>{SPINNER[frame]}</span>
        <span className="chat-working-text" style={{ color }}>{activity?.line || "Working…"}</span>
        {!!meta && <span className="chat-working-age">({meta})</span>}
      </div>
      {!!activity?.tool && (
        <div className="chat-working-tool">
          <span>⎿</span>
          <span className="chat-working-tool-text">{activity.tool}</span>
        </div>
      )}
    </div>
  );
}

const GAP_FOR_TIME = 20 * 60_000;
/** rows in the DOM at first; scrolling up reveals RENDER_STEP more before older messages are read */
const RENDER_FIRST = 120;
const RENDER_STEP = 80;
/** further from the bottom than this = "Jump to latest" shows */
const AWAY_PX = 260;
/** this close to the bottom = new content keeps it at the bottom */
const STICK_PX = 80;
/** this close to the top = reveal / load older */
const TOP_PX = 400;

/** One row of the list: a message of the transcript, or one just sent that the transcript does not have yet. */
type Row = { key: string; kind: "msg"; message: ChatMessage; divider: string | null; gap: number; found: boolean } | { key: string; kind: "out"; out: Out };

const dividerOf = (time: number) => new Date(time).toLocaleString("en-US", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });
const searchable = (m: ChatMessage) => m.blocks.map((b) => (b.kind === "text" ? b.text : b.kind === "tool" ? `${b.name} ${b.summary}` : "")).join("\n").toLowerCase();

const sameRow = (a: { row: Row; now: number }, b: { row: Row; now: number }) => {
  if (a.now !== b.now || a.row.kind !== b.row.kind) return false;
  if (a.row.kind === "out") return a.row.out === (b.row as typeof a.row).out;
  const r = b.row as typeof a.row;
  return a.row.message === r.message && a.row.divider === r.divider && a.row.gap === r.gap && a.row.found === r.found;
};

/** A message on its way, with what can be done about it. */
function OutRow({ out, now }: { out: Out; now: number }) {
  const { session, address, key } = useChat()!;
  const online = useSyncExternalStore(
    useCallback((fn: () => void) => session.subscribe(fn), [session]),
    () => session.state.kind === "connected",
    () => false,
  );
  const sendNow = () => session.sendQueued(address).catch((e) => toast(`Send now: ${e instanceof Error ? e.message : String(e)}`));
  return <OutBubble out={out} now={now} online={online} onRetry={() => void retryOut(session, key, out.id)} onDrop={() => dropOut(key, out.id)} onPush={sendNow} />;
}

const RowView = memo(function RowView({ row, now }: { row: Row; now: number }) {
  if (row.kind === "out")
    return (
      <div className="chat-item chat-gap-live" data-row={row.key}>
        <OutRow out={row.out} now={now} />
      </div>
    );
  return (
    <div className={`chat-item ${row.gap === 12 ? "chat-gap-same" : "chat-gap-turn"}`} data-row={row.key}>
      {row.divider && <div className="chat-divider">{row.divider}</div>}
      <Message message={row.message} now={now} found={row.found} />
    </div>
  );
}, sameRow);

export function ChatView({ session, address, agent, folder, onOpenTerminal, active = true }: { session: HerdrSession; address: string; agent?: Agent; /** the pane's folder, absolute (for @file and "Open file") */ folder?: string; onOpenTerminal: () => void; /** on screen now (chat view picked, pane shown, tab visible): the feed reads fast only then */ active?: boolean }) {
  const feed = useMemo(() => session.chat(address), [session, address]);
  // watched only while on screen: hidden behind the terminal, another tab or the window in the background = slow reads
  useEffect(() => {
    feed.watch(active);
    return () => feed.watch(false);
  }, [feed, active]);
  const { messages, prompt, available, loading, backfilling, activity, meta, todos, partial, readError } = useFeed(feed);
  // this host's agent: chips, drafts, the outbox and the rest are kept under host + address
  const key = useChatKey(session, address);
  const outbox = useOutbox(key);
  // what was waiting for the connection (or cut off when the page closed) is read back and sent
  useEffect(() => resumeOutbox(splitKey(key).profileId, session), [key, session]);
  const now = useNow();
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const [away, setAway] = useState(false);
  const [fresh, setFresh] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [more, setMore] = useState(true);
  const [limit, setLimit] = useState(RENDER_FIRST);
  const awayRef = useRef(false);
  const stick = useRef(true);
  /** until this time a jump to the bottom is scrolling there: scroll events on the way do not unstick */
  const following = useRef(0);
  const newest = useRef(messages[messages.length - 1]?.id);
  const working = agent?.status === "working";

  // -- search in this chat (pane menu, or Ctrl/Cmd+F): the messages loaded so far, with next / previous
  const searching = useSearching(key);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  const searchBox = useRef<HTMLInputElement>(null);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!searching || q.length < 2) return [] as string[];
    // newest first, as the eye goes: the first match is the latest one
    return messages.filter((m) => searchable(m).includes(q)).map((m) => m.id).reverse();
  }, [messages, query, searching]);
  const foundId = matches.length ? matches[Math.min(cursor, matches.length - 1)] : undefined;
  const older = () => matches.length && setCursor((c) => (c + 1) % matches.length);
  const newer = () => matches.length && setCursor((c) => (c - 1 + matches.length) % matches.length);
  const closeSearch = () => {
    setSearching(key, false);
    setQuery("");
  };

  // oldest first. What each row needs (the time divider, the gap above it) is worked out here once, so a row
  // only draws again when its own message changes. Only the newest `limit` messages are in the DOM.
  const msgRows = useMemo(() => {
    const rows: Row[] = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]!;
      const prev = messages[i - 1];
      rows.push({ key: m.id, kind: "msg", message: m, divider: prev && m.time - prev.time > GAP_FOR_TIME ? dividerOf(m.time) : null, gap: prev && prev.role === m.role ? 12 : 22, found: m.id === foundId });
    }
    return rows;
  }, [messages, foundId]);
  const hidden = Math.max(0, msgRows.length - limit);
  const data = useMemo(() => [...(hidden ? msgRows.slice(hidden) : msgRows), ...outbox.map((o): Row => ({ key: o.id, kind: "out", out: o }))], [msgRows, hidden, outbox]);

  // the transcript now has a message that was in the outbox: the bubble hands over to the real one
  useEffect(() => reconcile(key, messages), [key, messages]);

  // a new message at the bottom while scrolled up (older ones loading at the top do not count)
  const newestId = messages[messages.length - 1]?.id;
  useEffect(() => {
    if (newestId !== newest.current && awayRef.current) setFresh(true);
    newest.current = newestId;
  }, [newestId]);

  const loadEarlier = useCallback(async () => {
    if (loadingEarlier || !more || !messages.length) return;
    setLoadingEarlier(true);
    try {
      setMore(await feed.loadEarlier());
    } catch {
      setMore(false);
    } finally {
      setLoadingEarlier(false);
    }
  }, [feed, loadingEarlier, more, messages.length]);

  /** near the top: show more of what is loaded, else read older messages */
  const older$ = useRef<() => void>(() => {});
  older$.current = () => {
    if (hidden > 0) setLimit((l) => l + RENDER_STEP);
    else void loadEarlier();
  };

  const onScroll = useCallback(() => {
    const el = scroller.current;
    if (!el) return;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    // a jump to the bottom on its way (smooth scroll): still following, unless the user takes over (wheel / touch)
    if (Date.now() < following.current && dist >= STICK_PX) stick.current = true;
    else {
      following.current = 0;
      stick.current = dist < STICK_PX;
    }
    const far = dist > AWAY_PX;
    if (far !== awayRef.current) {
      awayRef.current = far;
      setAway(far);
      if (!far) setFresh(false);
    }
    if (el.scrollTop < TOP_PX) older$.current();
  }, []);

  const pinBottom = useCallback(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, []);

  const toBottom = useCallback(() => {
    const el = scroller.current;
    stick.current = true;
    following.current = Date.now() + 800;
    el?.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, []);
  const jump = () => {
    haptics.tap();
    toBottom();
  };

  // Keep the view where it is when rows are added above (revealed or loaded older), and at the bottom when stuck
  // there. Runs after every render, before paint.
  const anchor = useRef<{ first: string | undefined; height: number }>({ first: undefined, height: 0 });
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const first = data[0]?.key;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (first !== anchor.current.first && anchor.current.height) el.scrollTop += el.scrollHeight - anchor.current.height;
    anchor.current = { first, height: el.scrollHeight };
  });

  // content that grows by itself (streaming text, an image loading, a tool row opened, the box growing) while stuck
  // to the bottom stays at the bottom
  const listShown = data.length > 0;
  useEffect(() => {
    const el = scroller.current;
    const inner = content.current;
    if (!el || !inner) return;
    const ro = new ResizeObserver(() => {
      if (stick.current) pinBottom();
      anchor.current.height = el.scrollHeight;
    });
    ro.observe(inner);
    ro.observe(el);
    return () => ro.disconnect();
  }, [listShown, pinBottom]);

  // too few messages to scroll: older ones are read anyway (the app's onEndReached), once per first message
  const autoLoaded = useRef<string | undefined>(undefined);
  useEffect(() => {
    const el = scroller.current;
    if (!el || !more || loadingEarlier || !messages.length || hidden > 0) return;
    if (el.scrollHeight > el.clientHeight + TOP_PX) return;
    if (autoLoaded.current === messages[0]!.id) return;
    autoLoaded.current = messages[0]!.id;
    void loadEarlier();
  }, [messages, more, loadingEarlier, hidden, loadEarlier]);

  // a new conversation in this view (another address): back to the bottom, first rows only
  useEffect(() => {
    stick.current = true;
    setLimit(RENDER_FIRST);
    setMore(true);
  }, [feed]);

  // the search moved to another match: make sure its row is in the DOM, then bring it into view
  useEffect(() => {
    if (!foundId) return;
    const index = msgRows.findIndex((r) => r.key === foundId);
    if (index >= 0 && index < hidden) {
      setLimit(msgRows.length - index + 10);
      return;
    }
    const el = scroller.current?.querySelector<HTMLElement>(`[data-row="${CSS.escape(foundId)}"]`);
    if (el) {
      stick.current = false;
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }, [foundId, hidden]); // eslint-disable-line react-hooks/exhaustive-deps

  // the search bar: focused when it opens, and on every Ctrl/Cmd+F
  const [focusTick, setFocusTick] = useState(0);
  useEffect(() => {
    if (!searching) return;
    const box = searchBox.current;
    box?.focus();
    box?.select();
  }, [searching, focusTick]);

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      setSearching(key, true);
      setFocusTick((n) => n + 1);
    }
  };

  // a slash command or a resume on its way: shown until the conversation changes
  const feedKey = `${messages.length}:${messages[0]?.id ?? ""}:${messages[messages.length - 1]?.id ?? ""}`;
  const running = useRunning(address);
  useEffect(() => {
    if (running && running.seen !== feedKey) clearRunning(address);
  }, [running, feedKey, address]);
  const resume = useResumeRequest(address);

  const ctx = useMemo<ChatCtx>(() => ({ session, feed, address, key, machine: machineOf(address), folder }), [session, feed, address, key, folder]);
  const rootStyle = { ["--chat-max" as string]: `${MAX_WIDTH}px` } as CSSProperties;

  // no transcript at all (and not because it cannot be read right now): this pane has no chat
  // (a Claude Code on its sign-in / first-run screens has no transcript yet, but a question: it is shown)
  if (!available && !loading && !readError && !prompt) {
    return (
      <div className="chat-view" data-chat-drop="" style={rootStyle}>
        <div className="chat-empty">
          <div className="chat-empty-icon">
            <MessagesSquare size={28} />
          </div>
          <div className="chat-empty-title">No chat for this pane</div>
          <div className="chat-empty-text">Chat reads an agent&apos;s own transcript, and there is none here yet. It works with Claude Code; everything else is in the terminal.</div>
          <Button label="Open the terminal" icon={SquareTerminal} kind="ghost" small onPress={onOpenTerminal} style={{ marginTop: 10, height: 40 }} />
        </div>
      </div>
    );
  }

  const empty = data.length === 0;
  const q = query.trim();

  return (
    <ChatContext.Provider value={ctx}>
      <div className="chat-view" data-chat-drop="" style={rootStyle} tabIndex={-1} onKeyDown={onKeyDown}>
        {meta && (meta.model || meta.mode || meta.contextPct !== undefined) && <MetaBar meta={meta} session={session} address={address} feedKey={feedKey} working={working} />}
        {searching && (
          <div className="chat-search">
            <Search size={16} className="chat-search-icon" />
            <input
              ref={searchBox}
              className="chat-search-input"
              value={query}
              onChange={(e) => (setQuery(e.target.value), setCursor(0))}
              placeholder="Search this chat"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="search"
              aria-label="Search this chat"
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  if (e.shiftKey) newer();
                  else older();
                } else if (e.key === "ArrowUp") {
                  e.preventDefault();
                  older();
                } else if (e.key === "ArrowDown") {
                  e.preventDefault();
                  newer();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  closeSearch();
                }
              }}
            />
            <span className="chat-search-count">{q.length < 2 ? "" : matches.length ? `${Math.min(cursor, matches.length - 1) + 1} of ${matches.length}` : "None"}</span>
            <IconButton icon={ChevronUp} size={18} label="Older match (Enter)" disabled={matches.length < 2} onPress={older} />
            <IconButton icon={ChevronDown} size={18} label="Newer match (Shift+Enter)" disabled={matches.length < 2} onPress={newer} />
            <IconButton icon={X} size={18} label="Close the search (Esc)" onPress={closeSearch} />
          </div>
        )}
        {searching && more && q.length >= 2 && (
          <Tap className="chat-search-older" onPress={() => void loadEarlier()} disabled={loadingEarlier} label="Load older messages to search them too">
            {loadingEarlier ? <Spinner size={13} color="var(--dim)" /> : null}
            <span>{loadingEarlier ? "Loading older messages…" : "Only the loaded messages are searched. Load older ones"}</span>
          </Tap>
        )}
        {!!readError && (
          <div className="chat-read-error">
            <Spinner size={13} color="var(--working)" />
            <span className="chat-read-error-text">Can&apos;t read the transcript, retrying. {readError}</span>
          </div>
        )}
        <div className="chat-list-wrap">
          {(loading || (!!readError && !available)) && empty ? (
            <Skeleton />
          ) : empty ? (
            <div className="chat-empty">
              <div className="chat-empty-icon">
                <MessagesSquare size={28} />
              </div>
              <div className="chat-empty-title">Nothing said yet</div>
              <div className="chat-empty-text">Send a message to get this agent going.</div>
            </div>
          ) : (
            <div className="chat-list" ref={scroller} onScroll={onScroll} onWheel={() => (following.current = 0)} onTouchStart={() => (following.current = 0)}>
              <div className="chat-list-inner" ref={content}>
                <div className="chat-top">
                  {loadingEarlier || (backfilling && !hidden) ? <Spinner size={16} color="var(--dim)" /> : !more && !hidden ? <span className="chat-top-text">The start of this conversation</span> : null}
                </div>
                {data.map((row) => (
                  <RowView key={row.key} row={row} now={now} />
                ))}
                {running ? (
                  <div className="chat-item chat-gap-live">
                    <div className="chat-running">
                      <Spinner size={14} color="var(--muted)" />
                      <span className="chat-running-text">{running.label}</span>
                    </div>
                  </div>
                ) : working ? (
                  <div className="chat-item chat-gap-live">
                    {/* what the agent is writing right now, read from its screen: the transcript gets it when the turn ends */}
                    {!!partial && (
                      <div className="chat-partial">
                        <Markdown text={partial} dim />
                      </div>
                    )}
                    <Working activity={activity} since={agent?.since ?? 0} claude={agent?.program.key !== "codex"} />
                  </div>
                ) : null}
              </div>
            </div>
          )}
          {away && !empty && (
            <div className="chat-pill">
              <Tap className="chat-pill-tap" onPress={jump} label={fresh ? "New messages: jump to the latest" : "Jump to the latest message"}>
                {fresh && <span className="chat-pill-dot" />}
                <span className="chat-pill-text">{fresh ? "New messages" : "Jump to latest"}</span>
                <ArrowDown size={15} strokeWidth={2.4} />
              </Tap>
            </div>
          )}
        </div>
        <div className="chat-dock">
          <div className="chat-item chat-dock-inner">
            {todos && !prompt && <TodoStrip todos={todos} working={working} />}
            {prompt && <PromptCard key={prompt.question} prompt={prompt} feed={feed} session={session} address={address} />}
            <Composer session={session} feed={feed} address={address} chatKey={key} working={working} promptOpen={!!prompt} feedKey={feedKey} folder={folder} placeholder={prompt ? "Or tell it what to do instead" : agent ? `Message ${agent.program.name}` : "Message"} onSent={toBottom} />
          </div>
        </div>
        {resume && <ResumeSheet key={resume.n} session={session} address={address} query={resume.query} feedKey={feedKey} onClose={closeResume} />}
        <ImageViewer />
        <SelectText />
      </div>
    </ChatContext.Provider>
  );
}

/** The chat while its first read is on the way: grey bubbles breathing where messages will be. */
function Skeleton() {
  const line = (w: string, key: number) => <div key={key} className="chat-skel-line" style={{ width: w }} />;
  return (
    <div className="chat-skel" aria-label="Loading the conversation">
      <div className="chat-item chat-skel-inner">
        <div className="chat-skel-bubble" style={{ width: "62%" }} />
        <div className="chat-skel-lines">{[line("92%", 0), line("84%", 1), line("56%", 2)]}</div>
        <div className="chat-skel-tool" />
        <div className="chat-skel-lines">{[line("88%", 3), line("70%", 4)]}</div>
        <div className="chat-skel-bubble" style={{ width: "44%" }} />
        <div className="chat-skel-lines">{[line("80%", 5), line("38%", 6)]}</div>
      </div>
    </div>
  );
}
