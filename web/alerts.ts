// Alerts, as the Herdr app does: an agent that needs you (blocked) or finished (done) plays the app's sound
// in every open tab and, unless you are looking at it, shows a desktop notification that opens its pane.
// Notifications are Web Push (server/push.ts + web/sw.js), so they come with no herdr-web tab open; a browser
// without push (plain HTTP) falls back to notifications from an open tab.
// Sounds: the Herdr app's own bundled done/blocked MP3s (web/sounds).
import { useEffect, useRef, useState } from "react";
import { setLooking } from "./state.ts";
import type { Agent, Status, World } from "./types.ts";
import { NAME } from "./name.ts";

type Prefs = { sound: boolean; notify: boolean };
const KEY = "herdr-web.alerts";
const listeners = new Set<() => void>();

export function prefs(): Prefs {
  try {
    return { sound: true, notify: true, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return { sound: true, notify: true };
  }
}

export function setPrefs(p: Partial<Prefs>) {
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...prefs(), ...p }));
  } catch {}
  for (const fn of listeners) fn();
}

export function usePrefs(): Prefs {
  const [, bump] = useState(0);
  useEffect(() => {
    const fn = () => bump((n) => n + 1);
    listeners.add(fn);
    return () => void listeners.delete(fn);
  }, []);
  return prefs();
}

export function playSound(kind: "done" | "blocked") {
  const a = new Audio(`/sounds/${kind}.mp3`);
  a.play().catch(() => {});
}

/** Asks the browser for notifications (needs a click). Returns whether they are allowed. */
export async function allowNotifications(): Promise<boolean> {
  if (!("Notification" in window)) return false;
  if (Notification.permission === "granted") return true;
  if (Notification.permission === "denied") return false;
  return (await Notification.requestPermission()) === "granted";
}

/** Web Push works here: a secure origin (HTTPS) with service workers and push. */
export const pushSupported = () => isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** This browser is subscribed (the server notifies). Not subscribed (incognito, push refused) = open tabs notify. */
let pushActive = false;

const b64 = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** This browser's push subscription, made (or renewed after a server key change) and sent to the server. */
export async function enablePush(): Promise<string | null> {
  if (!pushSupported()) return `This browser cannot get notifications while ${NAME} is closed (needs HTTPS).`;
  if (!(await allowNotifications())) return "Notifications are blocked for this site in the browser's settings.";
  try {
    const reg = await navigator.serviceWorker.ready;
    const { publicKey } = await (await fetch("/api/push/key")).json();
    let sub = await reg.pushManager.getSubscription();
    const key = sub?.options.applicationServerKey;
    if (sub && key && btoa(String.fromCharCode(...new Uint8Array(key))) !== btoa(String.fromCharCode(...b64(publicKey)))) {
      await sub.unsubscribe();
      sub = null;
    }
    sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
    const r = await fetch("/api/push/subscribe", { method: "POST", body: JSON.stringify({ sub: sub.toJSON(), label: navigator.userAgent }) });
    if (!r.ok) return `Subscribe failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`;
    pushActive = true;
    return null;
  } catch (e: any) {
    return `Subscribe failed: ${e.message}`;
  }
}

export async function disablePush() {
  pushActive = false;
  if (!pushSupported()) return;
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription().catch(() => null);
  if (!sub) return;
  await fetch("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
  await sub.unsubscribe().catch(() => {});
}

/** Asks the server to push a test notification to this browser. */
export async function testPush(): Promise<string | null> {
  const sub = pushSupported() ? await (await navigator.serviceWorker.ready).pushManager.getSubscription() : null;
  if (!sub) return "Turn on Desktop notifications first.";
  const r = await fetch("/api/push/test", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) });
  return r.ok ? null : `Test failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`;
}

/** Only one open tab alerts for a given change (the first to claim it). */
function claim(key: string): boolean {
  try {
    const k = `herdr-web.alerted.${key}`;
    if (localStorage.getItem(k)) return false;
    localStorage.setItem(k, String(Date.now()));
    // forget claims older than a day
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const name = localStorage.key(i);
      if (name?.startsWith("herdr-web.alerted.") && Date.now() - Number(localStorage.getItem(name)) > 86_400_000) localStorage.removeItem(name);
    }
  } catch {}
  return true;
}

/** Watches agents and alerts on a change to Needs you or Done. `open` shows that agent's pane. */
export function useAlerts(world: World, focusedPane: string | undefined, open: (a: Agent) => void) {
  const last = useRef<Map<string, Status> | null>(null);
  // the server pushes nothing for the pane this tab shows while visible and focused
  useEffect(() => {
    const tell = () => setLooking(document.visibilityState === "visible" && document.hasFocus() ? focusedPane ?? null : null);
    tell();
    window.addEventListener("focus", tell);
    window.addEventListener("blur", tell);
    document.addEventListener("visibilitychange", tell);
    return () => {
      window.removeEventListener("focus", tell);
      window.removeEventListener("blur", tell);
      document.removeEventListener("visibilitychange", tell);
    };
  }, [focusedPane]);
  // keep this browser's subscription on the server (it may have been dropped or the key changed)
  useEffect(() => {
    if (prefs().notify && pushSupported() && Notification.permission === "granted") enablePush();
  }, []);
  useEffect(() => {
    if (!world.connected) return;
    const before = last.current;
    last.current = new Map(world.agents.map((a) => [a.address, a.status]));
    // the first world after loading is the starting point, not news
    if (!before) return;
    const p = prefs();
    for (const a of world.agents) {
      const was = before.get(a.address);
      if (!was || was === a.status || (a.status !== "blocked" && a.status !== "done")) continue;
      if (!claim(`${a.address}:${a.status}:${a.since}`)) continue;
      const looking = document.visibilityState === "visible" && document.hasFocus() && focusedPane === a.address;
      if (p.sound) playSound(a.status);
      // with push the server notifies (web/sw.js shows it); this is the fallback without push
      if (p.notify && !looking && !pushActive && "Notification" in window && Notification.permission === "granted") {
        const n = new Notification(`${a.spaceName} · ${a.detail}`, {
          body: `${a.status === "blocked" ? "Needs you" : "Done"}${a.machine ? ` · ${a.machine}` : ""} · ${a.program.name}`,
          tag: `herdr-web:${a.address}`,
          icon: "/herdr/logo.png",
        });
        n.onclick = () => {
          window.focus();
          open(a);
          n.close();
        };
      }
    }
  }, [world]);
}
