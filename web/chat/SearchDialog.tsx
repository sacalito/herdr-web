// Ported from herdr-app src/app/search.tsx (a screen there, a modal here; same behaviour).
// Search across every agent's conversations: first the copies kept in this browser ("In this browser", at once,
// offline too), then session.search greps the transcripts on their machines ("On the machines": only what the
// browser did not already find). A result opens that agent's pane on Chat (App's onOpen).
// Open with openSearch() (Ctrl/Cmd+K, the pane menu, the tab bar + menu); mounted once in web/App.tsx.
// Keys: type, Up/Down pick, Enter opens, Esc closes.
import { MonitorSmartphone, Search as SearchIcon, Server, TextSearch, X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SearchHit } from "../core/contract";
import type { World } from "../types";
import { ProgramIcon } from "../components/bits";
import { duration, useNow } from "./format";
import { IconButton, Spinner, Tap } from "./kit";
import { overlayOpen, toast } from "./overlay";
import { useCoreSession } from "./session";
import "./pane-chat.css";

// -- open / closed, so any part of the page can open it

let open = false;
const listeners = new Set<() => void>();
const emit = () => {
  for (const fn of listeners) fn();
};
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

export function openSearch() {
  if (open) return;
  open = true;
  emit();
}

export function closeSearch() {
  if (!open) return;
  open = false;
  emit();
}

export const useSearchOpen = () => useSyncExternalStore(subscribe, () => open, () => false);

/** The text with the searched words set off. */
function Marked({ text, query }: { text: string; query: string }) {
  const q = query.trim();
  const at = q ? text.toLowerCase().indexOf(q.toLowerCase()) : -1;
  if (at < 0) return <div className="chat-search-text">{text}</div>;
  return (
    <div className="chat-search-text">
      {text.slice(0, at)}
      <mark>{text.slice(at, at + q.length)}</mark>
      {text.slice(at + q.length)}
    </div>
  );
}

/**
 * Search all agents. `world` = herdr-web's world (names, icons, spaces); `onOpen(address, query)` shows that
 * agent's pane on Chat (the dialog is closed first).
 */
export function SearchDialog({ world, onOpen }: { world: World; onOpen: (address: string, query: string) => void }) {
  const shown = useSearchOpen();
  if (!shown) return null;
  return <SearchBody world={world} onOpen={onOpen} />;
}
export default SearchDialog;

function SearchBody({ world, onOpen }: { world: World; onOpen: (address: string, query: string) => void }) {
  const session = useCoreSession();
  const now = useNow();
  const [query, setQuery] = useState("");
  // local = the browser's hits (null: not searched yet); all = with the machines' (null: still asking them)
  const [result, setResult] = useState<{ query: string; local: SearchHit[] | null; all: SearchHit[] | null } | null>(null);
  const [pick, setPick] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const q = query.trim();
  const mine = q.length >= 2 && result?.query === q ? result : null;
  const waiting = q.length >= 2 && !mine?.all;

  // searches a moment after the typing stops
  useEffect(() => {
    if (!session || q.length < 2) return;
    let stop = false;
    const id = setTimeout(() => {
      let local: SearchHit[] = [];
      session
        .search(q, {
          limit: 60,
          onLocal: (hits) => {
            local = hits;
            if (!stop) setResult({ query: q, local: hits, all: null });
          },
        })
        .then(
          (hits) => !stop && setResult({ query: q, local, all: hits }),
          (e) => {
            if (stop) return;
            setResult({ query: q, local, all: local });
            toast(`Search: ${e instanceof Error ? e.message : String(e)}`);
          },
        );
    }, 350);
    return () => {
      stop = true;
      clearTimeout(id);
    };
  }, [session, q]);

  const here = mine?.local ?? [];
  const machines = mine?.all?.filter((h) => !h.local) ?? [];
  const hits = [...here, ...machines];
  const showGroups = !!mine && (here.length > 0 || machines.length > 0 || waiting);

  // a new list starts at its first hit
  useEffect(() => setPick(0), [q, here.length, machines.length]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-hit="${pick}"]`)?.scrollIntoView({ block: "nearest" });
  }, [pick]);

  const go = (h: SearchHit | undefined) => {
    if (!h?.address) return;
    closeSearch();
    onOpen(h.address, q);
  };

  // Esc closes (unless a sheet / toast dialog above it owns it)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || overlayOpen()) return;
      e.preventDefault();
      e.stopPropagation();
      closeSearch();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  const row = (h: SearchHit, i: number) => {
    const agent = world.agents.find((a) => a.address === h.address);
    const pane = world.panes.find((p) => p.id === h.address);
    const program = agent?.program ?? pane?.program;
    return (
      <div key={`${h.local ? "p" : "m"}:${h.address ?? h.sessionId}:${h.time}:${i}`} data-hit={i} onMouseMove={() => pick !== i && setPick(i)}>
        <Tap className={`chat-search-row${i === pick ? " on" : ""}`} scale={0.995} disabled={!h.address} onPress={() => go(h)}>
          {program?.icon ? <ProgramIcon program={program} /> : <TextSearch className="chat-search-icon" />}
          <div className="chat-search-main">
            <div className="chat-search-top">
              <span className="chat-search-title">{h.title ?? agent?.detail ?? "A past session"}</span>
              <span className="chat-search-age">{duration(now - h.time)}</span>
            </div>
            <Marked text={h.text} query={q} />
            <div className="chat-search-meta">{[agent?.spaceName, h.machine, h.address ? "" : "not open now"].filter(Boolean).join(" · ")}</div>
          </div>
        </Tap>
      </div>
    );
  };

  return (
    <div className="chat-modal" onMouseDown={(e) => e.target === e.currentTarget && closeSearch()}>
      <div className="chat-modal-box" role="dialog" aria-modal="true" aria-label="Search all agents">
        <div className="chat-search-bar">
          <SearchIcon size={17} />
          <input
            className="chat-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Words from any conversation"
            autoFocus
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Search all agents"
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setPick((p) => Math.min(hits.length - 1, p + 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setPick((p) => Math.max(0, p - 1));
              } else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                go(hits[pick]);
              }
            }}
          />
          {(waiting && !!session) || !session ? <Spinner size={15} color="var(--dim)" /> : null}
          <IconButton icon={X} label="Close" onPress={closeSearch} />
        </div>
        <div className="chat-search-list" ref={list}>
          {!showGroups ? (
            <div className="chat-search-empty">
              <TextSearch size={30} />
              <div>
                {!session
                  ? "Starting…"
                  : q.length < 2
                    ? "Type a word or two. The conversations kept in this browser are searched first, then every agent's on its own machine."
                    : waiting
                      ? "Searching…"
                      : `Nothing found for “${q}”.`}
              </div>
            </div>
          ) : (
            <>
              <div className="chat-search-section">
                <MonitorSmartphone size={14} />
                In this browser
              </div>
              {here.length ? here.map((h, i) => row(h, i)) : <div className="chat-search-note">Nothing in the conversations kept here.</div>}
              <div className="chat-search-section">
                <Server size={14} />
                On the machines
                {waiting && <Spinner size={12} color="var(--dim)" />}
              </div>
              {machines.length ? (
                machines.map((h, i) => row(h, here.length + i))
              ) : (
                <div className="chat-search-note">{!world.connected ? "Not connected: only what is in this browser." : waiting ? "Searching…" : "Nothing more on the machines."}</div>
              )}
            </>
          )}
        </div>
        <div className="chat-search-keys">
          <span>↑ ↓ pick</span>
          <span>Enter open</span>
          <span>Esc close</span>
        </div>
      </div>
    </div>
  );
}
