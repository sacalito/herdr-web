// herdr-web stand-in for herdr-app src/ui/kit.tsx: the pieces the chat uses (Tap, Button, IconButton, Spinner),
// same names and props where they make sense in a browser. Styles: ./chat.css (`chat-tap`, `chat-btn`,
// `chat-icon-btn`, `chat-spinner`).
// - Tap = a div with role="button" (so it can hold buttons): click/Enter/Space = onPress; right-click or a
//   500 ms touch hold = onLongPress. `scale` = how far it dips while pressed.
// - Buttons inside a Tap stop the click from reaching it.
import type { LucideIcon } from "lucide-react";
import { type CSSProperties, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode, useRef } from "react";
import { Spinner as WebSpinner } from "../components/bits";
import * as haptics from "./haptics";
import { C } from "./theme";
import "./chat.css";

type PressEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>;

const LONG_PRESS_MS = 500;

export type TapProps = {
  style?: CSSProperties;
  className?: string;
  onPress?: (e: PressEvent) => void;
  onLongPress?: (e: PressEvent | PointerEvent<HTMLElement>) => void;
  /** how far it dips while held (0.97 = 3%) */
  scale?: number;
  haptic?: boolean;
  disabled?: boolean;
  children?: ReactNode;
  /** tooltip */
  title?: string;
  /** aria-label (the app's accessibilityLabel) */
  label?: string;
  accessibilityLabel?: string;
};

/** A pressable that dips slightly while held. */
export function Tap({ style, className, onPress, onLongPress, scale = 0.97, disabled, children, title, label, accessibilityLabel }: TapProps) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longFired = useRef(false);
  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled || undefined}
      aria-label={label ?? accessibilityLabel}
      title={title}
      className={`chat-tap${disabled ? " disabled" : ""}${className ? ` ${className}` : ""}`}
      style={{ ["--tap-scale" as string]: String(scale), ...style }}
      onClick={(e) => {
        if (disabled) return;
        if (longFired.current) {
          longFired.current = false;
          return;
        }
        onPress?.(e);
      }}
      onKeyDown={(e) => {
        if (disabled || e.target !== e.currentTarget) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onPress?.(e);
        }
      }}
      onContextMenu={
        onLongPress
          ? (e) => {
              if (disabled) return;
              e.preventDefault();
              clear();
              onLongPress(e);
            }
          : undefined
      }
      onPointerDown={
        onLongPress
          ? (e) => {
              longFired.current = false;
              if (disabled || e.pointerType === "mouse") return;
              clear();
              timer.current = setTimeout(() => {
                timer.current = null;
                longFired.current = true;
                haptics.bump();
                onLongPress(e);
              }, LONG_PRESS_MS);
            }
          : undefined
      }
      onPointerUp={onLongPress ? clear : undefined}
      onPointerLeave={onLongPress ? clear : undefined}
      onPointerCancel={onLongPress ? clear : undefined}
    >
      {children}
    </div>
  );
}

export function IconButton({ icon: Icon, onPress, color, size = 18, disabled, label, style, className }: { icon: LucideIcon; onPress?: () => void; color?: string; size?: number; disabled?: boolean; label: string; style?: CSSProperties; className?: string }) {
  return (
    <button
      type="button"
      className={`chat-icon-btn${className ? ` ${className}` : ""}`}
      style={style}
      disabled={disabled}
      title={label}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onPress?.();
      }}
    >
      <Icon size={size} color={color ?? "currentColor"} strokeWidth={2} />
    </button>
  );
}

export type ButtonKind = "solid" | "accent" | "ghost" | "danger" | "plain";

export function Button({ label, onPress, kind = "solid", icon: Icon, small, busy, disabled, style, className }: { label: string; onPress?: () => void; kind?: ButtonKind; icon?: LucideIcon; small?: boolean; busy?: boolean; disabled?: boolean; style?: CSSProperties; className?: string }) {
  return (
    <button
      type="button"
      className={`chat-btn chat-btn-${kind}${small ? " small" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      disabled={disabled || busy}
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onPress?.();
      }}
    >
      {busy ? <Spinner size={small ? 13 : 15} color="currentColor" /> : Icon ? <Icon size={small ? 14 : 16} strokeWidth={2.2} /> : null}
      <span className="chat-btn-label">{label}</span>
    </button>
  );
}

/** The Herdr spinner (herdr-web bits.tsx) with the app's props: size in px, color (default --working). */
export function Spinner({ size = 14, color, className }: { size?: number; color?: string; className?: string }) {
  return (
    <span className={`chat-spinner${className ? ` ${className}` : ""}`} style={{ width: size, height: size, color: color ?? C.working }}>
      <WebSpinner className="chat-spin-svg" />
    </span>
  );
}
