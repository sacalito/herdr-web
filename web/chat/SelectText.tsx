// Ported from herdr-app src/ui/chat/SelectText.tsx at 5772389 (same exports: openSelectText, SelectText), DOM.
// "Select text" from a message's actions: the whole message in a sheet where any part of it can be selected and
// copied (a read-only text box). Desktop: a centered dialog; phones: full screen. Esc or the X closes.
// Mounted by every ChatView, drawn once (useFirstMounted), in a portal on <body>. Styles: ./viewer.css.
import { X } from "lucide-react";
import { useEffect, useRef, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import * as haptics from "./haptics";
import { useFirstMounted } from "./ImageViewer";
import { IconButton } from "./kit";
import { toast } from "./overlay";
import "./viewer.css";

let open: string | null = null;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => (listeners.add(fn), () => void listeners.delete(fn));

export function openSelectText(text: string) {
  open = text;
  emit();
}
const close = () => {
  open = null;
  emit();
};

export function SelectText() {
  const text = useSyncExternalStore(subscribe, () => open, () => null);
  const mine = useFirstMounted("select-text");
  if (text === null || !mine) return null;
  return createPortal(<Sheet text={text} />, document.body);
}

function Sheet({ text }: { text: string }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    box.current?.focus();
    box.current?.setSelectionRange(0, 0);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
  const copyAll = () =>
    navigator.clipboard.writeText(text).then(
      () => {
        haptics.success();
        toast("Copied", "ok");
      },
      () => toast("Could not copy"),
    );
  return (
    <div className="chat-select-back" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="chat-select" role="dialog" aria-label="Select text">
        <div className="chat-select-bar">
          <IconButton icon={X} label="Close" onPress={close} />
          <span className="chat-select-title">Select text</span>
          <button type="button" className="chat-select-copy" onClick={copyAll}>Copy all</button>
        </div>
        <div className="chat-select-hint">Select the part you want, then copy it (Ctrl/Cmd+C).</div>
        <textarea ref={box} className="chat-select-text" value={text} readOnly spellCheck={false} />
      </div>
    </div>
  );
}
