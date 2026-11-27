// File viewer + download: list a folder and stream a file, on this computer or on a machine
// (through hc machine.exec, so any machine herdr-core has added works, any file size).
import { statSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { HcConnection } from "./hc/connection.ts";

const PIECE = 4 * 1024 * 1024;

export type Entry = { name: string; dir: boolean; size: number; mtime: number; link?: boolean };

const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  bmp: "image/bmp", ico: "image/x-icon", avif: "image/avif", pdf: "application/pdf", mp4: "video/mp4", webm: "video/webm",
  mov: "video/quicktime", mkv: "video/x-matroska", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg", m4a: "audio/mp4",
  flac: "audio/flac", json: "application/json", html: "text/plain", htm: "text/plain", zip: "application/zip",
  gz: "application/gzip", tar: "application/x-tar",
};
export const mimeOf = (path: string) => MIME[path.split(".").pop()?.toLowerCase() ?? ""] ?? "application/octet-stream";

/** One folder: folders first, then files, by name. */
export async function list(hc: HcConnection, machine: string | null, path: string): Promise<{ path: string; entries: Entry[] }> {
  if (!machine) {
    const items = await readdir(path, { withFileTypes: true });
    const entries = await Promise.all(
      items.map(async (d) => {
        try {
          const st = await stat(join(path, d.name));
          return { name: d.name, dir: st.isDirectory(), size: st.size, mtime: st.mtimeMs, link: d.isSymbolicLink() || undefined };
        } catch {
          return { name: d.name, dir: false, size: 0, mtime: 0, link: true };
        }
      }),
    );
    return { path, entries: sort(entries) };
  }
  // GNU find on the machine: type (following links), size, mtime, name; NUL-separated
  const r = await hc.call(
    "machine.exec",
    { argv: ["sh", "-c", 'cd -- "$1" && pwd && find . -mindepth 1 -maxdepth 1 -printf "%Y\\t%y\\t%s\\t%T@\\t%f\\0"', "sh", path], on: machine, timeout: 20 },
    undefined,
    30_000,
  );
  if (r.code !== 0) throw new Error(Buffer.from(r.stderr, "base64").toString().trim() || `cannot list ${path}`);
  const out = Buffer.from(r.stdout, "base64").toString();
  const nl = out.indexOf("\n");
  const entries = out
    .slice(nl + 1)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [type, own, size, mtime, ...name] = line.split("\t");
      return { name: name.join("\t"), dir: type === "d", size: Number(size), mtime: Number(mtime) * 1000, link: own === "l" || undefined };
    });
  return { path: out.slice(0, nl), entries: sort(entries) };
}

function sort(e: Entry[]) {
  return e.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

/** A file as an HTTP response: inline (viewer) or as a download. */
export async function fileResponse(hc: HcConnection, machine: string | null, path: string, download: boolean): Promise<Response> {
  const name = basename(path);
  const headers = (size: number) => ({
    "content-type": mimeOf(path),
    "content-length": String(size),
    "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(name)}`,
    "cache-control": "no-store",
  });
  if (!machine) {
    const st = statSync(path);
    if (st.isDirectory()) throw new Error("that is a folder");
    return new Response(Bun.file(path), { headers: headers(st.size) });
  }
  const s = await hc.call("machine.exec", { argv: ["stat", "-L", "-c", "%s %F", "--", path], on: machine, timeout: 20 });
  if (s.code !== 0) throw new Error(Buffer.from(s.stderr, "base64").toString().trim() || "not found");
  const [sizeText, ...kind] = Buffer.from(s.stdout, "base64").toString().trim().split(" ");
  if (kind.join(" ") === "directory") throw new Error("that is a folder");
  const size = Number(sizeText);
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(ctl) {
      if (offset >= size) return ctl.close();
      const r = await hc.call(
        "machine.exec",
        { argv: ["dd", `if=${path}`, `bs=${PIECE}`, `skip=${offset / PIECE}`, "count=1", "status=none"], on: machine, timeout: 120 },
        undefined,
        130_000,
      );
      const bytes = Buffer.from(r.stdout, "base64");
      if (r.code !== 0 || !bytes.length) return ctl.error(new Error("read failed"));
      offset += bytes.length;
      ctl.enqueue(new Uint8Array(bytes));
    },
  });
  return new Response(body, { headers: headers(size) });
}


const where = (machine: string | null) => (machine ? { on: machine } : {});
const stderr = (r: { code: number; stderr: string }) => Buffer.from(r.stderr, "base64").toString().trim() || `exit ${r.code}`;

/** Deletes a file, a link or a whole folder. Refuses `/` and top-level folders (`/etc`, `/root`). The browser asks first. */
export async function removePath(hc: HcConnection, machine: string | null, path: string): Promise<void> {
  if (path.split("/").filter(Boolean).length < 2) throw new Error("refused: a top-level folder");
  const r = await hc.call("machine.exec", {
    argv: ["sh", "-c", 'if [ -d "$1" ] && [ ! -L "$1" ]; then rm -rf -- "$1"; else rm -- "$1"; fi', "sh", path],
    timeout: 300,
    ...where(machine),
  }, undefined, 310_000);
  if (r.code !== 0) throw new Error(stderr(r));
}

/** Zips this server is making: zip path -> done / error (kept until the next zip of the same folder). */
const zips = new Map<string, { done?: true; error?: string }>();

/**
 * Folder download: zips `path` into /tmp/herdr-web/zips/<name>.zip on its machine (replaced each time).
 * hc kills anything an exec leaves in the background, so this server holds the exec (hc max: 600 s) and the
 * browser polls zipState: a big folder outlives Cloudflare's 100 s request limit. `zip`, else python3's
 * zipfile. Written to <zip>.part, renamed when done.
 */
export async function zipStart(hc: HcConnection, machine: string | null, path: string): Promise<string> {
  const prep = `set -e
[ -d "$1" ] || { echo "not a folder: $1" >&2; exit 1; }
command -v zip >/dev/null || command -v python3 >/dev/null || { echo "neither zip nor python3 on this machine" >&2; exit 1; }
mkdir -p -m 700 /tmp/herdr-web/zips
out="/tmp/herdr-web/zips/$(basename "$1").zip"
rm -f "$out" "$out.part"
printf %s "$out"`;
  const r = await hc.call("machine.exec", { argv: ["sh", "-c", prep, "sh", path], timeout: 20, ...where(machine) });
  if (r.code !== 0) throw new Error(stderr(r));
  const out = Buffer.from(r.stdout, "base64").toString();
  const run = `cd "$(dirname "$1")"; n="$(basename "$1")"
if command -v zip >/dev/null; then zip -qry "$2.part" "$n"; else python3 -m zipfile -c "$2.part" "$n"; fi && mv "$2.part" "$2"`;
  zips.set(out, {});
  hc.call("machine.exec", { argv: ["sh", "-c", run, "sh", path, out], timeout: 600, ...where(machine) }, undefined, 610_000)
    .then((z) => zips.set(out, z.code === 0 ? { done: true } : { error: stderr(z) }))
    .catch((e) => zips.set(out, { error: e.message }));
  return out;
}

/** A zip from zipStart: done, failed (with zip's message), or still going (bytes written so far). */
export async function zipState(hc: HcConnection, machine: string | null, zip: string): Promise<{ done?: true; error?: string; bytes?: number }> {
  const st = zips.get(zip);
  if (!st) throw new Error("no such zip (herdr-web restarted?)");
  if (st.done || st.error) return st;
  const r = await hc.call("machine.exec", { argv: ["sh", "-c", 'wc -c < "$1.part" 2>/dev/null || echo 0', "sh", zip], timeout: 20, ...where(machine) });
  return { bytes: Number(Buffer.from(r.stdout, "base64").toString().trim()) || 0 };
}
