// Ported from herdr-app src/ui/format.ts at 5772389 (verbatim).
// Small text helpers, the same as herdr-web's (bits.tsx, Sidebar.tsx, Files.tsx, upload.ts).
import { useEffect, useState } from "react";

/** "<1m", "12m", "3h", "2d" like the Herdr app. */
export function duration(ms: number) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

/** The time now, ticking every 30 s so ages stay current. */
export function useNow(every = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), every);
    return () => clearInterval(t);
  }, [every]);
  return now;
}

/** The Herdr app's git tail: repo and branch, leaving out what the name or main/master already says. */
export function gitTail(name: string, git: { repo?: string; branch?: string }) {
  const same = (a?: string) => !!a && a.toLowerCase() === name.toLowerCase();
  const branch = !git.branch || same(git.branch) || git.branch === "main" || git.branch === "master" ? "" : git.branch;
  const repo = same(git.repo) ? "" : git.repo ?? "";
  return [repo, branch].filter(Boolean).join(" · ");
}

export function fileSize(n: number) {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

/** A path as a shell reads it: bare when safe, else in single quotes. */
export function quote(p: string) {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}

export const joinPath = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
export const parentPath = (dir: string) => (dir === "/" ? "/" : dir.replace(/\/[^/]+\/?$/, "") || "/");
export const baseName = (path: string) => path.replace(/\/+$/, "").split("/").pop() || "/";

/** "screenshot-20261130-142501.png": what a pasted image is called (herdr-web upload.ts). */
export function screenshotName(ext = "png", at = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `screenshot-${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}.${ext}`;
}

/** "14:05" today, "Nov 28" before. */
export function clock(ms: number, now = Date.now()) {
  const d = new Date(ms);
  const sameDay = new Date(now).toDateString() === d.toDateString();
  if (sameDay) return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.replace(/^data:[^,]*,/, "");
  const bin = globalThis.atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return globalThis.btoa(bin);
}
