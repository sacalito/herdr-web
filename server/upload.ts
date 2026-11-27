// Sending files to a machine: drops, pastes and the Attach button land beside a terminal; the
// Files panel's Upload button lands in the folder shown.
// Terminal files go to /tmp/herdr-web/<terminal>/ on the terminal's machine (a restart wipes them; copy a
// file elsewhere to keep it). Written with hc `file.write`; past 8 MB the rest is
// appended in 8 MB pieces. A dropped folder is recreated there. The browser then pastes the path.
// Files over 100 MB (Cloudflare's request limit) come in 25 MB pieces: the first one claims the
// name (/api/put, /api/upload), the rest go to /api/append.
import type { HcConnection } from "./hc/connection.ts";

const CHUNK = 8 * 1024 * 1024;
const SLOW_MS = 180_000;

type Where = { on?: string };
const machineOf = (terminal: string) => (terminal.includes("/") ? terminal.split("/")[0]! : null);
const where = (machine: string | null): Where => (machine ? { on: machine } : {});
const on = (terminal: string) => where(machineOf(terminal));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
const err = (r: { code: number; stderr: string }) => Buffer.from(r.stderr, "base64").toString().trim() || `exit ${r.code}`;

/** A relative path with no way out of its folder. */
export function safeRel(rel: string): string | null {
  const parts = rel.split("/").filter((p) => p && p !== ".");
  if (!parts.length || parts.some((p) => p === ".." || p.includes("\0"))) return null;
  return parts.join("/");
}

async function append(hc: HcConnection, w: Where, path: string, bytes: Uint8Array) {
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const r = await hc.call(
      "machine.exec",
      { argv: ["sh", "-c", 'cat >> "$1"', "sh", path], input: b64(bytes.subarray(i, i + CHUNK)), timeout: 170, ...w },
      undefined,
      SLOW_MS,
    );
    if (r.code !== 0) throw new Error(`append failed: ${err(r)}`);
  }
}

/** Writes a claimed (empty) file: the first 8 MB with `file.write`, the rest appended. */
async function write(hc: HcConnection, w: Where, path: string, bytes: Uint8Array) {
  await hc.call("file.write", { path, data: b64(bytes.subarray(0, CHUNK)), ...w }, undefined, SLOW_MS);
  if (bytes.length > CHUNK) await append(hc, w, path, bytes.subarray(CHUNK));
}

/** Where a terminal's files go on its machine: /tmp, so a restart wipes them. */
const baseDir = (terminal: string) => `/tmp/herdr-web/${terminal.split("/").pop()}`;

/**
 * Claims a free name in `dir`: `name`, else `name-2.ext`, `name-3.ext`... Returns the claimed path.
 * kind `file` / `dir`: under /tmp/herdr-web, folders made, only the owner can read them.
 * kind `here`: an existing folder (Files panel), the file made with the machine's default mode.
 */
async function claim(hc: HcConnection, w: Where, dir: string, name: string, kind: "file" | "dir" | "here"): Promise<string> {
  const script = `set -e
if [ "$3" = here ]; then [ -d "$1" ] || { echo "no folder $1" >&2; exit 1; }
else mkdir -p -m 700 /tmp/herdr-web; mkdir -p -m 700 "$1"; fi
case "$2" in *.*) stem="\${2%.*}"; ext=".\${2##*.}";; *) stem="$2"; ext="";; esac
f="$1/$2"; i=2
while [ -e "$f" ]; do f="$1/$stem-$i$ext"; i=$((i+1)); done
if [ "$3" = dir ]; then mkdir -m 700 "$f"; elif [ "$3" = file ]; then : > "$f"; chmod 600 "$f"; else : > "$f"; fi
printf %s "$f"`;
  const r = await hc.call("machine.exec", { argv: ["sh", "-c", script, "sh", dir, name, kind], timeout: 20, ...w });
  if (r.code !== 0) throw new Error(`could not make ${dir}/${name}: ${err(r)}`);
  return Buffer.from(r.stdout, "base64").toString();
}

/** One file for the terminal. Returns where it landed, as the terminal's machine sees it. */
export async function putFile(hc: HcConnection, terminal: string, name: string, bytes: Uint8Array): Promise<string> {
  const path = await claim(hc, on(terminal), baseDir(terminal), name, "file");
  await write(hc, on(terminal), path, bytes);
  return path;
}

/** A new, unused folder for a dropped folder: `<base>/<name>`, else `<name>-2`... */
export async function makeDir(hc: HcConnection, terminal: string, name: string): Promise<string> {
  return claim(hc, on(terminal), baseDir(terminal), name, "dir");
}

/** One file inside a dropped folder (missing subfolders are made). */
export async function putInDir(hc: HcConnection, terminal: string, dir: string, rel: string, bytes: Uint8Array): Promise<string> {
  const path = `${dir}/${rel}`;
  await write(hc, on(terminal), path, bytes);
  return path;
}

/** Files panel upload: one file into the folder shown on `machine` (null = this computer). Never overwrites. */
export async function putInFolder(hc: HcConnection, machine: string | null, dir: string, name: string, bytes: Uint8Array): Promise<string> {
  const path = await claim(hc, where(machine), dir, name, "here");
  await write(hc, where(machine), path, bytes);
  return path;
}

/** The next piece of a big upload: appended only when the file is exactly `at` bytes long (no gaps, no doubles). */
export async function appendAt(hc: HcConnection, machine: string | null, path: string, at: number, bytes: Uint8Array) {
  const w = where(machine);
  const r = await hc.call("machine.exec", {
    argv: ["sh", "-c", 's=$(wc -c < "$1") || exit 1; [ "$s" -eq "$2" ] || { echo "file is $s bytes, expected $2" >&2; exit 1; }', "sh", path, String(at)],
    timeout: 20,
    ...w,
  });
  if (r.code !== 0) throw new Error(`append refused: ${err(r)}`);
  await append(hc, w, path, bytes);
}
