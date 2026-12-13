// Ported from herdr-app src/ui/chat/ResumeSheet.tsx at 5772389 (same export and props), DOM version.
// The resume picker: the agent's past sessions (session.sessions), searched and picked.
// A pick resumes right away (session.resume = `/resume <id>` on the agent); the chat follows within a second.
// Desktop: a centered modal (PickSheet's shell); phones: a tall bottom sheet. Keys: type to search,
// ArrowUp/Down move, Enter resumes the highlighted (first) match, Esc closes. Refresh = the header button
// (the app's pull-to-refresh).
import { History, RefreshCw, Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { HerdrSession, PastSession } from "../core/contract";
import { duration, useNow } from "./format";
import * as haptics from "./haptics";
import { Button, IconButton, Tap } from "./kit";
import { toast } from "./overlay";
import { clearRunning, setRunning } from "./commands";
import { useScrollIntoView, useSheetKeys } from "./PickSheet";
import "./picksheet.css";
import "./resume.css";

function Skeleton() {
  return (
    <div className="chat-resume-skel" aria-label="Loading sessions">
      {[72, 54, 80, 61, 68].map((w, i) => (
        <div key={i} className="chat-resume-skel-row">
          <div className="chat-resume-skel-line" style={{ width: `${w}%`, height: 14 }} />
          <div className="chat-resume-skel-line" style={{ width: "92%" }} />
          <div className="chat-resume-skel-line" style={{ width: "34%", height: 9 }} />
        </div>
      ))}
    </div>
  );
}

export function ResumeSheet({ session, address, query, feedKey, onClose }: { session: HerdrSession; address: string; /** search words to start with */ query: string; /** what the conversation looks like now (for the "Resuming…" state) */ feedKey: string; onClose: () => void }) {
  const now = useNow();
  const [search, setSearch] = useState(query);
  const [state, setState] = useState<{ list: PastSession[] | null; error: string | null }>({ list: null, error: null });
  const [tick, setTick] = useState(0);
  const [loadedTick, setLoadedTick] = useState(-1);
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let stop = false;
    session.sessions(address).then(
      (l) => !stop && (setState({ list: [...l].sort((a, b) => b.mtime - a.mtime), error: null }), setLoadedTick(tick)),
      (e) => !stop && (setState((old) => ({ list: old.list, error: e instanceof Error ? e.message : String(e) })), setLoadedTick(tick)),
    );
    return () => {
      stop = true;
    };
  }, [session, address, tick]);

  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    if (!state.list || !words.length) return state.list ?? [];
    return state.list.filter((p) => {
      const hay = `${p.title} ${p.lastPrompt ?? ""} ${p.id}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    });
  }, [state.list, search]);

  // the highlight starts on the first session that can be resumed (the current one cannot)
  const firstFree = Math.max(0, shown.findIndex((p) => !p.current));
  useEffect(() => setActive(firstFree), [search, state.list, firstFree]);
  const at = Math.min(active, Math.max(0, shown.length - 1));
  useScrollIntoView(list, at);

  const pick = useCallback(
    async (p: PastSession) => {
      if (p.current) return;
      haptics.bump();
      setRunning(address, "Resuming…", feedKey);
      onClose();
      try {
        await session.resume(address, p.id);
      } catch (e) {
        clearRunning(address);
        toast(`Resume: ${e instanceof Error ? e.message : String(e)}`);
      }
    },
    [session, address, feedKey, onClose],
  );

  useSheetKeys({
    onClose,
    onMove: (by) => shown.length && setActive((a) => (Math.min(a, shown.length - 1) + by + shown.length) % shown.length),
    onEnter: () => {
      const p = shown[at];
      if (p) void pick(p);
    },
  });

  const refreshing = loadedTick !== tick;
  const refresh = () => setTick((x) => x + 1);

  return createPortal(
    <div className="chat-pick-scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="chat-pick-sheet tall chat-resume" role="dialog" aria-label="Resume a session">
        <div className="chat-pick-grab" />
        <div className="chat-pick-head">
          <div className="chat-pick-heading">Resume a session</div>
          <div className="chat-pick-head-actions">
            <IconButton icon={RefreshCw} size={16} label="Refresh" className={refreshing && state.list ? "chat-resume-spin" : undefined} disabled={refreshing} onPress={refresh} />
            <IconButton icon={X} label="Close (Esc)" onPress={onClose} />
          </div>
        </div>
        <label className="chat-pick-search">
          <Search size={15} color="var(--dim)" />
          <input autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search sessions" spellCheck={false} autoComplete="off" aria-label="Search sessions" />
          {!!search && <IconButton icon={X} size={14} label="Clear the search" onPress={() => setSearch("")} />}
        </label>
        <div className="chat-pick-list" ref={list}>
          {state.list === null && !state.error ? (
            <Skeleton />
          ) : shown.length === 0 ? (
            <div className="chat-resume-note">
              <History size={30} color="var(--dim)" />
              {state.error ? (
                <>
                  <div className="chat-resume-note-title">Could not list the sessions</div>
                  <div className="chat-resume-note-text error">{state.error}</div>
                  <Button label="Try again" kind="ghost" small busy={refreshing} onPress={refresh} style={{ marginTop: 6 }} />
                </>
              ) : search.trim() ? (
                <>
                  <div className="chat-resume-note-title">Nothing matches</div>
                  <div className="chat-resume-note-text">No past session has “{search.trim()}” in its title or last prompt.</div>
                </>
              ) : (
                <>
                  <div className="chat-resume-note-title">No past sessions</div>
                  <div className="chat-resume-note-text">Sessions of this agent&apos;s folder show up here once there are some.</div>
                </>
              )}
            </div>
          ) : (
            shown.map((p, i) => (
              <div key={p.id} data-row={i} onMouseMove={() => i !== at && setActive(i)}>
                <Tap className={`chat-resume-row${i === at ? " active" : ""}${p.current ? " current" : ""}`} scale={0.995} disabled={p.current} onPress={() => void pick(p)} label={`Resume ${p.title}`}>
                  <div className="chat-resume-top">
                    <div className="chat-resume-title">{p.title}</div>
                    {p.current && <span className="chat-resume-badge">Current</span>}
                  </div>
                  {!!p.lastPrompt && <div className="chat-resume-prompt">{p.lastPrompt}</div>}
                  <div className="chat-resume-meta">
                    {duration(now - p.mtime)} ago{p.messages ? ` · ${p.messages} ${p.messages === 1 ? "message" : "messages"}` : ""}
                  </div>
                </Tap>
              </div>
            ))
          )}
        </div>
        {!!shown.length && (
          <div className="chat-pick-kbd">
            <kbd>↑</kbd> <kbd>↓</kbd> move · <kbd>Enter</kbd> resume · <kbd>Esc</kbd> close
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
