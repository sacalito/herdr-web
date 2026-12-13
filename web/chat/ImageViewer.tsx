// Ported from herdr-app src/ui/chat/ImageViewer.tsx at 5772389 (same export), DOM version.
// An image from the chat, full screen: wheel or pinch to zoom, drag to move, double click / double tap to zoom in
// and out, a click on the image at normal size, the X or Esc closes.
// Mounted by every ChatView (as in the app) but drawn once: only the first mounted ChatView draws it
// (useFirstMounted), in a portal on <body>. Styles: ./viewer.css.
import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { closeImage, useOpenImage } from "./store";
import "./viewer.css";

// -- one drawer per overlay kind, however many chat views are mounted (panes are kept mounted)
const owners = new Map<string, string[]>();
const ownerListeners = new Set<() => void>();
const ownerSubscribe = (fn: () => void) => (ownerListeners.add(fn), () => void ownerListeners.delete(fn));
const ownerEmit = () => ownerListeners.forEach((fn) => fn());

/** true in the first mounted component that asks for `kind` (the next one takes over when it unmounts). */
export function useFirstMounted(kind: string): boolean {
  const id = useId();
  useEffect(() => {
    owners.set(kind, [...(owners.get(kind) ?? []), id]);
    ownerEmit();
    return () => {
      owners.set(kind, (owners.get(kind) ?? []).filter((x) => x !== id));
      ownerEmit();
    };
  }, [kind, id]);
  return useSyncExternalStore(ownerSubscribe, () => owners.get(kind)?.[0] === id, () => false);
}

export function ImageViewer() {
  const uri = useOpenImage();
  const mine = useFirstMounted("image-viewer");
  if (!uri || !mine) return null;
  return createPortal(<Viewer uri={uri} />, document.body);
}

const MIN = 0.8;
const MAX = 6;
const clamp = (v: number, a: number, b: number) => Math.max(a, Math.min(b, v));

function Viewer({ uri }: { uri: string }) {
  const [view, setView] = useState({ scale: 1, x: 0, y: 0, anim: true });
  const viewRef = useRef(view);
  viewRef.current = view;
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ startScale: number; startDist: number; startX: number; startY: number; px: number; py: number; moved: boolean } | null>(null);
  const lastTap = useRef(0);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        closeImage();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /** back inside the edges (or centered when not zoomed) */
  const settle = (v: { scale: number; x: number; y: number }) => {
    if (v.scale <= 1) return setView({ scale: 1, x: 0, y: 0, anim: true });
    const maxX = (window.innerWidth * (v.scale - 1)) / 2;
    const maxY = (window.innerHeight * (v.scale - 1)) / 2;
    setView({ scale: v.scale, x: clamp(v.x, -maxX, maxX), y: clamp(v.y, -maxY, maxY), anim: true });
  };

  const toggleZoom = () => {
    const zoomed = viewRef.current.scale > 1.2;
    setView(zoomed ? { scale: 1, x: 0, y: 0, anim: true } : { ...viewRef.current, scale: 2.5, anim: true });
  };

  const dist = () => {
    const [a, b] = [...pointers.current.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };

  return (
    <div
      className="chat-viewer"
      role="dialog"
      aria-label="Image"
      onWheel={(e) => {
        const v = viewRef.current;
        const scale = clamp(v.scale * Math.exp(-e.deltaY * 0.0015), 1, MAX);
        setView(scale <= 1 ? { scale: 1, x: 0, y: 0, anim: false } : { ...v, scale, anim: false });
      }}
      onPointerDown={(e) => {
        if ((e.target as HTMLElement).closest(".chat-viewer-close")) return;
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const v = viewRef.current;
        gesture.current = { startScale: v.scale, startDist: dist(), startX: v.x, startY: v.y, px: e.clientX, py: e.clientY, moved: gesture.current?.moved ?? false };
        if (pointers.current.size === 1) gesture.current.moved = false;
      }}
      onPointerMove={(e) => {
        if (!pointers.current.has(e.pointerId) || !gesture.current) return;
        pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        const g = gesture.current;
        if (pointers.current.size >= 2) {
          g.moved = true;
          const d = dist();
          if (g.startDist > 0) setView((v) => ({ ...v, scale: clamp((g.startScale * d) / g.startDist, MIN, MAX), anim: false }));
          return;
        }
        const dx = e.clientX - g.px;
        const dy = e.clientY - g.py;
        if (Math.abs(dx) + Math.abs(dy) > 4) g.moved = true;
        if (viewRef.current.scale > 1) setView((v) => ({ ...v, x: g.startX + dx, y: g.startY + dy, anim: false }));
      }}
      onPointerUp={(e) => {
        pointers.current.delete(e.pointerId);
        const g = gesture.current;
        if (pointers.current.size > 0) {
          // one finger left after a pinch: it pans from here
          const [p] = [...pointers.current.values()];
          const v = viewRef.current;
          if (p && g) gesture.current = { ...g, startScale: v.scale, startDist: 0, startX: v.x, startY: v.y, px: p.x, py: p.y };
          return;
        }
        gesture.current = null;
        settle(viewRef.current);
        if (g?.moved) return;
        // a tap: two within 300 ms zoom, one alone (not zoomed) closes
        const now = Date.now();
        if (now - lastTap.current < 300) {
          lastTap.current = 0;
          toggleZoom();
          return;
        }
        lastTap.current = now;
        const tapTime = now;
        setTimeout(() => {
          if (lastTap.current === tapTime && viewRef.current.scale <= 1.05) closeImage();
        }, 300);
      }}
      onPointerCancel={(e) => {
        pointers.current.delete(e.pointerId);
        gesture.current = null;
        settle(viewRef.current);
      }}
    >
      <img
        className="chat-viewer-img"
        src={uri}
        alt=""
        draggable={false}
        style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`, transition: view.anim ? "transform 0.22s ease-out" : "none" }}
      />
      <button type="button" className="chat-viewer-close" onClick={closeImage} aria-label="Close">
        <X size={22} />
      </button>
    </div>
  );
}
