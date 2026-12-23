// Ported from herdr-app src/ui/chat/Message.tsx at the 2026-12-22 send-now change (same exports: messageText, OutBubble, Message), DOM.
// One chat message: user bubbles on the right, the assistant's text across the width (markdown), thinking folded,
// tool calls as rows, images as thumbnails. Message actions (copy, select text, copy as Markdown, share, quote,
// send again) open on a long press (touch) or a right-click (desktop; with text selected inside the message the
// browser's own menu shows instead, so a selection can be copied). Styles: ./message.css.
import { ChevronRight, Copy, FileCode2, Lightbulb, Quote, RotateCcw, Share as ShareIcon, TextSelect } from "lucide-react";
import { memo, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import type { ChatBlock, ChatMessage } from "../core/contract";
import { useChat } from "./context";
import { getDraft, setDraft } from "./drafts";
import { clock } from "./format";
import * as haptics from "./haptics";
import { Spinner, Tap } from "./kit";
import { Markdown } from "./Markdown";
import { stale } from "./outbox-logic";
import { sheet, toast, type SheetAction } from "./overlay";
import { openSelectText } from "./SelectText";
import { openImage, sendMessage, type Out } from "./store";
import { ToolGroup, type ToolBlock } from "./Tools";
import "./message.css";

function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`chat-think${open ? " open" : ""}`}>
      <Tap className="chat-think-head" onPress={() => setOpen((o) => !o)} scale={0.98} label={open ? "Hide the thinking" : "Show the thinking"}>
        <Lightbulb size={15} />
        <span className="chat-think-label">Thought</span>
        <ChevronRight size={14} className="chat-think-chevron" />
      </Tap>
      {open && (
        <div className="chat-think-body">
          <Markdown text={text} dim />
        </div>
      )}
    </div>
  );
}

function Picture({ block }: { block: Extract<ChatBlock, { kind: "image" }> }) {
  if (!block.base64) return <span className="chat-image-missing">Image</span>;
  const uri = `data:${block.mediaType};base64,${block.base64}`;
  return (
    <Tap className="chat-image" onPress={() => openImage(uri)} scale={0.98} label="Open the image">
      <img src={uri} alt="" loading="lazy" decoding="async" draggable={false} />
    </Tap>
  );
}

/** A message's words: its text blocks joined (markdown as written). */
export const messageText = (m: ChatMessage) => m.blocks.map((b) => (b.kind === "text" ? b.text : "")).filter(Boolean).join("\n\n");

/** Markdown with its marks taken off, for a plain copy. */
const plain = (md: string) =>
  md
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");

const copy = (text: string) => void navigator.clipboard.writeText(text).then(() => toast("Copied", "ok"), () => toast("Could not copy"));

/** Long-press / right-click on a message: copy, share, quote it into the message box, send a prompt again. */
function useActions(m: ChatMessage) {
  const chat = useChat();
  return () => {
    const body = messageText(m);
    if (!body) return;
    haptics.bump();
    const actions: SheetAction[] = [
      { label: "Copy", icon: Copy, onPress: () => copy(m.role === "user" ? body : plain(body)) },
      { label: "Select text", icon: TextSelect, onPress: () => openSelectText(m.role === "user" ? body : plain(body)) },
    ];
    if (m.role === "assistant") actions.push({ label: "Copy as Markdown", icon: FileCode2, onPress: () => copy(body) });
    // the system share sheet where the browser has one (phones); elsewhere Copy does it
    if (typeof navigator.share === "function") actions.push({ label: "Share", icon: ShareIcon, onPress: () => void navigator.share({ text: body }).catch(() => {}) });
    if (chat) {
      actions.push({
        label: "Quote in my message",
        icon: Quote,
        onPress: () => {
          const quoted = body.split("\n").map((l) => `> ${l}`).join("\n");
          const now = getDraft(chat.key);
          setDraft(chat.key, `${now ? `${now.trimEnd()}\n\n` : ""}${quoted}\n\n`);
        },
      });
      if (m.role === "user") actions.push({ label: "Send this prompt again", icon: RotateCcw, onPress: () => void sendMessage(chat.session, chat.key, body) });
    }
    sheet({
      title: m.role === "user" ? "Your message" : "The agent's answer",
      message: body.length > 140 ? `${body.slice(0, 140).trim()}…` : body,
      actions,
    });
  };
}

const LONG_PRESS_MS = 350;

/**
 * The app's onLongPress for a plain block of content (not a button): right-click opens it on desktop (unless text is
 * selected inside), a 350 ms touch hold on phones. Clicks pass through untouched (links, tool rows, code Copy).
 */
function usePressMenu(open: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const firedAt = useRef(0);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  return {
    onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
      // a touch hold already opened it (Android fires contextmenu too)
      if (Date.now() - firedAt.current < 1000) return void e.preventDefault();
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim() && e.currentTarget.contains(sel.anchorNode)) return;
      if ((e.target as HTMLElement).closest("a, button, textarea, input")) return;
      e.preventDefault();
      clear();
      open();
    },
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.pointerType === "mouse") return;
      clear();
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = setTimeout(() => {
        timer.current = null;
        firedAt.current = Date.now();
        open();
      }, LONG_PRESS_MS);
    },
    onPointerMove: (e: ReactPointerEvent<HTMLElement>) => {
      if (timer.current && start.current && Math.abs(e.clientX - start.current.x) + Math.abs(e.clientY - start.current.y) > 10) clear();
    },
    onPointerUp: clear,
    onPointerCancel: clear,
  };
}

/** What a message on its way says under it, and what can be done with it. */
function outStatus(out: Out, now: number, online: boolean): { label: string; busy?: boolean; alert?: "bad" | "warn"; action?: string; canDrop?: boolean; canPush?: boolean } {
  switch (out.state) {
    case "sending":
      return { label: now - (out.sentAt ?? out.time) > 5000 ? "Still sending…" : "Sending…", busy: true };
    case "queued":
      return { label: "Queued: it reads this when the turn ends", canDrop: true, canPush: true };
    case "sent":
      return { label: "Sent", canDrop: true };
    case "waiting":
      // never sent by itself after 10 minutes: the agent may have moved on
      return stale(out, now) ? { label: "Not sent yet", alert: "warn", action: "Send now", canDrop: true } : { label: !online ? "Waiting for the connection" : out.error ? `Waiting: ${out.error}` : "Waiting to be sent", canDrop: true };
    case "unsure":
      // it settles by itself (outbox-logic.ts verdict); the person is only asked when it cannot
      if (!out.ask) return online ? { label: "Checking if it arrived…", busy: true, canDrop: true } : { label: "Waiting for the connection", canDrop: true };
      return { label: out.error ? `May not have arrived. ${out.error}` : "May not have arrived", alert: "warn", action: "Send again", canDrop: true };
    case "failed":
      return { label: `Not sent${out.error ? `: ${out.error}` : ""}`, alert: "bad", action: "Retry", canDrop: true };
  }
}

/** A message that was just sent and is not in the transcript yet, with where it is. */
export const OutBubble = memo(function OutBubble({ out, now, online, onRetry, onDrop, onPush }: { out: Out; now: number; /** the host is connected */ online: boolean; onRetry: () => void; onDrop: () => void; /** queued: ctrl+enter, like the terminal */ onPush?: () => void }) {
  const st = outStatus(out, now, online);
  return (
    <div className="chat-user">
      <div className={`chat-bubble chat-out${st.alert ? ` ${st.alert}` : ""}`}>
        <div className="chat-user-text">{out.text}</div>
      </div>
      <div className={`chat-out-status${st.alert ? ` ${st.alert}` : ""}`}>
        {st.busy && <Spinner size={11} color="var(--dim)" />}
        <span className="chat-time chat-out-label">{st.label}</span>
        {!!st.action && (
          <button type="button" className="chat-out-action accent" onClick={onRetry} aria-label={st.action === "Send now" ? "Send this message now" : "Check the chat, then send it if it is not there"}>
            {st.action}
          </button>
        )}
        {/* Claude Code's ctrl+enter: the queued message is read now (ctrl+b left it queued, 2026-12-22) */}
        {st.canPush && !!onPush && (
          <button type="button" className="chat-out-action accent" onClick={onPush} aria-label="Send it now: ctrl+enter, the agent reads it without waiting for the turn to end">
            Send now
          </button>
        )}
        {st.canDrop && (
          <button type="button" className="chat-out-action" onClick={onDrop} aria-label="Delete this message">
            Delete
          </button>
        )}
      </div>
    </div>
  );
});

type Part = { kind: "tools"; tools: ToolBlock[]; key: string } | { kind: "block"; block: Exclude<ChatBlock, { kind: "tool" }>; key: string };

/** Joins consecutive tool blocks, so they draw as one card. */
function parts(blocks: ChatBlock[]): Part[] {
  const out: Part[] = [];
  blocks.forEach((b, i) => {
    const last = out[out.length - 1];
    if (b.kind === "tool") {
      if (last?.kind === "tools") last.tools.push(b);
      else out.push({ kind: "tools", tools: [b], key: `t${b.id}` });
    } else if (b.kind !== "text" || b.text.trim()) out.push({ kind: "block", block: b, key: `b${i}` });
  });
  return out;
}

export const Message = memo(function Message({ message: m, now, found }: { message: ChatMessage; now: number; /** the in-chat search is on this message */ found?: boolean }) {
  const actions = useActions(m);
  const press = usePressMenu(actions);
  if (m.role === "system") {
    const text = m.blocks.map((b) => (b.kind === "text" ? b.text : "")).join(" ").trim();
    return text ? <div className="chat-system">{text}</div> : null;
  }
  if (m.role === "user") {
    const text = m.blocks.map((b) => (b.kind === "text" ? b.text : "")).filter(Boolean).join("\n\n");
    const images = m.blocks.filter((b): b is Extract<ChatBlock, { kind: "image" }> => b.kind === "image");
    return (
      <div className="chat-user">
        {images.map((b, i) => <Picture key={i} block={b} />)}
        {!!text && (
          <div className={`chat-bubble${found ? " found" : ""}`} {...press}>
            <div className="chat-user-text">{text}</div>
          </div>
        )}
        <span className="chat-time">{clock(m.time, now)}</span>
      </div>
    );
  }
  return (
    <div className={`chat-assistant${found ? " found" : ""}`} {...press}>
      {parts(m.blocks).map((p) =>
        p.kind === "tools" ? (
          <ToolGroup key={p.key} tools={p.tools} />
        ) : p.block.kind === "text" ? (
          <Markdown key={p.key} text={p.block.text} />
        ) : p.block.kind === "thinking" ? (
          <Thinking key={p.key} text={p.block.text} />
        ) : (
          <Picture key={p.key} block={p.block} />
        ),
      )}
    </div>
  );
});
