// Tab reorder by drag, as in the Mac app: the dragged tab follows the pointer along the strip, the others
// slide out of its way (130 ms, styles.css), and it lands in the gap on release. Mouse and pen only.
import { type CSSProperties, type PointerEvent as ReactPointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";

/** A press that moves this far (px) is a drag, not a click. */
const DRAG_START = 4;
/** How long the dropped order is shown while the world does not have it yet. */
const KEEP = 5000;

/** Where a dragged tab lands among the `others` (their widths, in order, the dragged one taken out): the slot
 *  it holds now, moved on while its `center` is past the middle of the tab next to the gap. That neighbor then
 *  takes the freed place, `width` away, so going back takes as far again: no flicker at a boundary. Held
 *  against either end of the strip, it lands there, however wide it is. Widths include the strip's gap. */
export function landing(others: number[], width: number, center: number, slot: number): number {
  slot = Math.max(0, Math.min(others.length, slot));
  const total = others.reduce((sum, w) => sum + w, 0) + width;
  if (center - width / 2 <= 0.5) return 0;
  if (center + width / 2 >= total - 0.5) return others.length;
  let gap = others.slice(0, slot).reduce((sum, w) => sum + w, 0);
  for (;;) {
    if (slot < others.length && center > gap + width + others[slot]! / 2) gap += others[slot++]!;
    else if (slot > 0 && center < gap - others[slot - 1]! / 2) gap -= others[--slot]!;
    else return slot;
  }
}

/** Eats the click (and dblclick) that letting go of a drag makes, also one cancelled with the button still down. */
function swallowClick() {
  const eat = (e: Event) => {
    // detail 0 = from the keyboard: not the one
    if ((e as MouseEvent).detail) e.stopPropagation(), e.preventDefault();
  };
  const off = () => {
    for (const [type, fn] of all) window.removeEventListener(type, fn, true);
  };
  const released = () => void setTimeout(off);
  // a new press: the old click is not coming
  const all: [string, (e: Event) => void][] = [["click", eat], ["dblclick", eat], ["pointerup", released], ["pointerdown", off]];
  for (const [type, fn] of all) window.addEventListener(type, fn, true);
}

/** The dragged tab: `x` = how far it is from its own place, `slot` = where it lands, `step` = how far the others slide. */
type Drag = { id: string; x: number; slot: number; step: number };

/** Drag-to-reorder for the tabs in `strip` (its only children, in the order of the returned `tabs`).
 *  `move` puts tab `id` where tab `to` is now; null = it failed. */
export function useTabDrag<T extends { id: string }>(space: string | undefined, world: T[], move: (id: string, to: string) => Promise<unknown>) {
  const [drag, setDrag] = useState<Drag | null>(null);
  // the order just dropped, shown until the world (it comes back over the WebSocket) has it too
  const [kept, setKept] = useState<{ space?: string; ids: string[] } | null>(null);
  const keeping =
    !!kept && kept.space === space && kept.ids.length === world.length &&
    kept.ids.every((id) => world.some((t) => t.id === id)) && kept.ids.some((id, i) => world[i]!.id !== id);
  const tabs = keeping ? kept.ids.map((id) => world.find((t) => t.id === id)!) : world;
  useEffect(() => {
    if (kept && !keeping) setKept(null);
  }, [kept, keeping]);
  useEffect(() => {
    if (!kept) return;
    const t = setTimeout(() => setKept(null), KEEP);
    return () => clearTimeout(t);
  }, [kept]);

  const strip = useRef<HTMLDivElement>(null);
  const live = useRef({ space, tabs, move });
  const gesture = useRef<{ sync: () => void; end: () => void } | null>(null);
  // every render: the tabs, their widths or the space may have changed under a drag
  useLayoutEffect(() => {
    live.current = { space, tabs, move };
    gesture.current?.sync();
  });
  useEffect(() => () => gesture.current?.end(), []);

  const press = (e: ReactPointerEvent<HTMLElement>, id: string) => {
    if (e.button !== 0 || e.pointerType === "touch" || (e.target as Element).closest("input, .tab-close")) return;
    gesture.current?.end();
    const el = strip.current!;
    const home = live.current.space;
    const { pointerId, clientX: x0, clientY: y0 } = e;
    const grab = x0 - e.currentTarget.getBoundingClientRect().left;
    let at = { x: x0, y: y0 };
    let dragging = false;
    let slot = 0;

    // where the dragged tab is and where it lands, from the pointer and the strip as they are now
    // (offsetLeft / offsetWidth: transforms do not change them)
    const place = () => {
      const from = live.current.tabs.findIndex((t) => t.id === id);
      const els = [...el.children] as HTMLElement[];
      const gap = parseFloat(getComputedStyle(el).columnGap) || 0;
      const first = els[0]!.offsetLeft;
      const end = els.at(-1)!.offsetLeft + els.at(-1)!.offsetWidth;
      // each tab with the gap after it
      const widths = els.map((n, i) => (els[i + 1]?.offsetLeft ?? end + gap) - n.offsetLeft);
      const step = widths[from]!;
      // kept inside the part of the strip that shows (within 1 px of an end = at it: scrollLeft can be fractional)
      const min = el.scrollLeft < first + 1 ? first : el.scrollLeft;
      const right = el.scrollLeft + el.clientWidth;
      const max = (right > end - 1 ? end : right) - (step - gap);
      const left = Math.max(min, Math.min(max, at.x - el.getBoundingClientRect().left + el.scrollLeft - grab));
      // above or below the row the others go back home: letting go there moves nothing (past its ends = at that end)
      const row = el.parentElement!.getBoundingClientRect();
      const inRow = at.y >= row.top && at.y <= row.bottom;
      slot = inRow ? landing(widths.filter((_w, i) => i !== from), step, left - first + step / 2, slot) : from;
      return { from, slot, step, x: left - els[from]!.offsetLeft };
    };
    const show = () => {
      const { x, step } = place();
      setDrag((d) => (d && d.id === id && d.x === x && d.slot === slot && d.step === step ? d : { id, x, slot, step }));
    };

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // let go where no pointerup reached us
      if (!(ev.buttons & 1)) return end();
      at = { x: ev.clientX, y: ev.clientY };
      if (!dragging) {
        if (Math.hypot(at.x - x0, at.y - y0) < DRAG_START) return;
        dragging = true;
        slot = live.current.tabs.findIndex((t) => t.id === id);
        swallowClick();
      }
      show();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      if (!dragging) return end();
      at = { x: ev.clientX, y: ev.clientY };
      const { from, slot: to } = place();
      end();
      if (to === from) return;
      const { tabs, space, move } = live.current;
      const ids = tabs.map((t) => t.id);
      ids.splice(to, 0, ...ids.splice(from, 1));
      const next = { space, ids };
      setKept(next);
      move(id, tabs[to]!.id).then((made) => made === null && setKept((k) => (k === next ? null : k)));
    };
    const onCancel = (ev: PointerEvent) => ev.pointerId === pointerId && end();
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !dragging) return;
      // the terminal must not get it
      ev.preventDefault();
      ev.stopPropagation();
      end();
    };
    const noSelect = (ev: Event) => ev.preventDefault();
    const onScroll = () => dragging && show();
    const end = () => {
      gesture.current = null;
      window.removeEventListener("pointermove", onMove, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onCancel, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("selectstart", noSelect, true);
      window.removeEventListener("blur", end);
      el.removeEventListener("scroll", onScroll);
      setDrag(null);
    };
    window.addEventListener("pointermove", onMove, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onCancel, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("selectstart", noSelect, true);
    // not in the capture phase: only the window's own blur, not an element's
    window.addEventListener("blur", end);
    el.addEventListener("scroll", onScroll);
    gesture.current = {
      end,
      sync: () => {
        if (live.current.space !== home || !live.current.tabs.some((t) => t.id === id)) end();
        else if (dragging) show();
      },
    };
  };

  const from = drag ? tabs.findIndex((t) => t.id === drag.id) : -1;
  /** The transform of the tab at `i` while a drag is on. */
  const style = (i: number): CSSProperties | undefined => {
    if (!drag || from < 0) return;
    const x = i === from ? drag.x : i < from ? (i >= drag.slot ? drag.step : 0) : i <= drag.slot ? -drag.step : 0;
    return { transform: `translateX(${x}px)` };
  };
  return { tabs, strip, press, style, dragged: from >= 0 ? drag!.id : null };
}
