// Copied verbatim from herdr-app src/core/files.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// Files, load and machines through hc machine.exec: ports of herdr-web server/files.ts,
// server/upload.ts, /api/load, /api/ssh-key and /api/machine-add. Everything runs on the machine
// named (null = the hub's own core), so a folder listing works the same on every machine.
import type { FileEntry, MachineLoad } from "./contract";
import type { HcClient } from "./hc";
import { b64text, base64Decode, base64Encode, concat, utf8Decode } from "./bytes";

/** A piece of a file per call: hc exec output and file.write input are capped at 8 MB. */
export const PIECE = 4 * 1024 * 1024;
const SLOW_S = 170;

const where = (m: string | null) => (m ? { on: m } : {});

type Exec = { code: number | null; stdout: string; stderr: string; timed_out?: boolean };

async function run(hc: HcClient, m: string | null, argv: string[], opts: { timeout?: number; input?: Uint8Array } = {}): Promise<Exec> {
  const timeout = opts.timeout ?? 20;
  return hc.call<Exec>(
    "machine.exec",
    { argv, timeout, ...(opts.input ? { input: base64Encode(opts.input) } : {}), ...where(m) },
    { timeoutMs: (timeout + 10) * 1000 },
  );
}

const sh = (script: string, ...args: string[]) => ["sh", "-c", script, "sh", ...args];
const errOf = (r: Exec) => (r.timed_out ? "timed out" : b64text(r.stderr).trim() || `exit ${r.code}`);

/** One folder: folders first, then files, by name. GNU find (Linux machines). */
export async function ls(hc: HcClient, m: string | null, path: string): Promise<FileEntry[]> {
  const r = await run(hc, m, sh('cd -- "$1" && pwd && find . -mindepth 1 -maxdepth 1 -printf "%Y\\t%y\\t%s\\t%T@\\t%f\\0"', path), { timeout: 20 });
  if (r.code !== 0) throw new Error(errOf(r) || `cannot list ${path}`);
  const out = b64text(r.stdout);
  const nl = out.indexOf("\n");
  const dir = out.slice(0, nl);
  const entries: FileEntry[] = out
    .slice(nl + 1)
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const [type, own, size, mtime, ...name] = line.split("\t");
      const n = name.join("\t");
      return {
        name: n,
        path: dir === "/" ? `/${n}` : `${dir}/${n}`,
        dir: type === "d",
        size: Number(size),
        mtime: Math.round(Number(mtime) * 1000),
        ...(own === "l" ? { link: true } : {}),
      };
    });
  return entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
}

/** A file's size in bytes (links followed). Refuses folders. */
export async function fileSize(hc: HcClient, m: string | null, path: string): Promise<number> {
  const r = await run(hc, m, sh('[ -d "$1" ] && { echo "that is a folder" >&2; exit 1; }; wc -c < "$1"', path));
  if (r.code !== 0) throw new Error(errOf(r));
  return Number(b64text(r.stdout).trim());
}

/** Bytes of a file: from `offset` (default 0), `length` bytes (default: to the end), in 4 MB pieces. */
export async function readFile(hc: HcClient, m: string | null, path: string, opts: { offset?: number; length?: number } = {}): Promise<Uint8Array> {
  let at = Math.max(0, Math.floor(opts.offset ?? 0));
  let left = opts.length ?? Infinity;
  const parts: Uint8Array[] = [];
  while (left > 0) {
    const n = Math.min(PIECE, left);
    const r = await run(hc, m, sh('[ -d "$1" ] && { echo "that is a folder" >&2; exit 1; }; tail -c +"$2" "$1" | head -c "$3"', path, String(at + 1), String(n)), { timeout: 120 });
    if (r.code !== 0) throw new Error(errOf(r));
    const got = base64Decode(r.stdout);
    parts.push(got);
    at += got.length;
    left -= got.length;
    if (got.length < n) break;
  }
  return parts.length === 1 ? parts[0]! : concat(parts);
}

/**
 * Claims a free name in an existing folder: `name`, else `name-2.ext`, `name-3.ext`... and makes it
 * empty. Returns the claimed path (never overwrites anything).
 */
const CLAIM = `set -e
[ -d "$1" ] || { echo "no folder $1" >&2; exit 1; }
case "$2" in *.*) stem="\${2%.*}"; ext=".\${2##*.}";; *) stem="$2"; ext="";; esac
f="$1/$2"; i=2
while [ -e "$f" ]; do f="$1/$stem-$i$ext"; i=$((i+1)); done
: > "$f"
printf %s "$f"`;

/** Upload into a folder: claim a name, write the first piece (file.write), append the rest in pieces. */
export async function upload(hc: HcClient, m: string | null, dir: string, name: string, bytes: Uint8Array, onProgress?: (sent: number) => void): Promise<string> {
  if (!name || name.includes("/") || name === "." || name === "..") throw new Error("bad file name");
  const c = await run(hc, m, sh(CLAIM, dir.replace(/\/+$/, "") || "/", name));
  if (c.code !== 0) throw new Error(`could not make ${dir}/${name}: ${errOf(c)}`);
  const path = b64text(c.stdout);
  await hc.call("file.write", { path, data: base64Encode(bytes.subarray(0, PIECE)), ...where(m) }, { timeoutMs: SLOW_S * 1000 });
  let sent = Math.min(PIECE, bytes.length);
  onProgress?.(sent);
  while (sent < bytes.length) {
    const piece = bytes.subarray(sent, sent + PIECE);
    // appended only when the file is exactly `sent` bytes long: no gaps, no doubles
    const r = await run(hc, m, sh('s=$(wc -c < "$1") || exit 1; [ "$s" -eq "$2" ] || { echo "file is $s bytes, expected $2" >&2; exit 1; }; cat >> "$1"', path, String(sent)), {
      timeout: SLOW_S,
      input: piece,
    });
    if (r.code !== 0) throw new Error(`upload failed: ${errOf(r)}`);
    sent += piece.length;
    onProgress?.(sent);
  }
  return path;
}

/** Deletes a file, a link or a whole folder. Refuses `/` and top-level folders (`/etc`, `/root`). */
export async function remove(hc: HcClient, m: string | null, path: string): Promise<void> {
  if (!path.startsWith("/") || path.split("/").filter((p) => p && p !== ".").length < 2 || path.split("/").includes(".."))
    throw new Error("refused: / or a top-level folder");
  const r = await run(hc, m, sh('if [ -d "$1" ] && [ ! -L "$1" ]; then rm -rf -- "$1"; else rm -- "$1"; fi', path), { timeout: 300 });
  if (r.code !== 0) throw new Error(errOf(r));
}

export const ZIP_DIR = "/tmp/herdr-web/zips";
const ZIP_PREP = `set -e
[ -d "$1" ] || { echo "not a folder: $1" >&2; exit 1; }
command -v zip >/dev/null || command -v python3 >/dev/null || { echo "neither zip nor python3 on this machine" >&2; exit 1; }
mkdir -p -m 700 ${ZIP_DIR}
out="${ZIP_DIR}/$(basename "$1").zip"
rm -f "$out" "$out.part"
printf %s "$out"`;
const ZIP_RUN = `cd "$(dirname "$1")"; n="$(basename "$1")"
if command -v zip >/dev/null; then zip -qry "$2.part" "$n"; else python3 -m zipfile -c "$2.part" "$n"; fi && mv "$2.part" "$2"`;

/**
 * Zips a folder into /tmp/herdr-web/zips/<name>.zip on its machine (replaced each time) and resolves
 * its path once done. hc ends anything an exec leaves in the background, so the call is held until
 * zip finishes: at most 600 s (hc's exec limit), then it fails.
 */
export async function zip(hc: HcClient, m: string | null, path: string): Promise<string> {
  const p = await run(hc, m, sh(ZIP_PREP, path));
  if (p.code !== 0) throw new Error(errOf(p));
  const out = b64text(p.stdout);
  const r = await run(hc, m, sh(ZIP_RUN, path, out), { timeout: 600 });
  if (r.code !== 0) throw new Error(r.timed_out ? "zip took longer than 10 minutes" : errOf(r));
  return out;
}

const LOAD = `head -1 /proc/stat; sleep 0.5; head -1 /proc/stat; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo; df -P -l -x tmpfs -x devtmpfs -x overlay -x squashfs -x efivarfs 2>/dev/null | awk 'NR>1 && $1 ~ /^\\/dev\\//{sub("%","",$5); v=$5+0; if(v>d)d=v} END{print "disk " d+0}'`;

/** CPU over half a second, memory without the file cache, and the fullest /dev/* disk. Linux (/proc). */
export async function machineLoad(hc: HcClient, m: string | null): Promise<MachineLoad> {
  const r = await run(hc, m, ["sh", "-c", LOAD], { timeout: 10 });
  if (r.code !== 0) throw new Error(errOf(r));
  return parseLoad(b64text(r.stdout));
}

export function parseLoad(out: string): MachineLoad {
  const cpus = [...out.matchAll(/^cpu\s+(.*)$/gm)].map((x) => x[1]!.trim().split(/\s+/).map(Number));
  const sample = (c: number[]) => ({ idle: (c[3] ?? 0) + (c[4] ?? 0), total: c.reduce((a, b) => a + b, 0) });
  let cpu = 0;
  if (cpus.length >= 2) {
    const a = sample(cpus[0]!);
    const b = sample(cpus[1]!);
    if (b.total > a.total) cpu = Math.round(100 * (1 - (b.idle - a.idle) / (b.total - a.total)));
  }
  const kb = (k: string) => Number(new RegExp(`^${k}:\\s+(\\d+)`, "m").exec(out)?.[1] ?? 0);
  const memTotal = kb("MemTotal");
  const mem = memTotal ? Math.round(100 * (1 - kb("MemAvailable") / memTotal)) : 0;
  const disk = Number(/^disk (\d+)/m.exec(out)?.[1] ?? 0);
  return { cpu: clamp(cpu), mem: clamp(mem), disk: clamp(disk) };
}

const clamp = (n: number) => (Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0);

/** The hub's own ssh public key (read only: never made here). id_rsa first, like herdr-web. */
export async function hubPublicKey(hc: HcClient): Promise<string> {
  const r = await run(hc, null, sh('for k in id_rsa id_ed25519 id_ecdsa; do f="$HOME/.ssh/$k.pub"; [ -f "$f" ] && { cat "$f"; exit 0; }; done; echo "the hub has no ssh key in ~/.ssh" >&2; exit 3'));
  if (r.code !== 0) throw new Error(errOf(r));
  return b64text(r.stdout).trim();
}

const ADD = `t="$1"; n="$2"
case "$t" in *:[0-9]*) h="\${t%:*}"; p="\${t##*:}";; *) h="$t"; p="";; esac
ssh -o StrictHostKeyChecking=accept-new -o BatchMode=yes -o ConnectTimeout=10 \${p:+-p "$p"} "$h" true </dev/null >/dev/null || { echo "ssh to $t failed: authorize the hub's key there first" >&2; exit 2; }
bin=$(command -v herdr-core || command -v hc || echo "$HOME/.local/bin/herdr-core")
if [ -n "$n" ]; then exec "$bin" machine add --install --json --name "$n" "$t"; else exec "$bin" machine add --install --json "$t"; fi`;

/**
 * Add machine, as herdr-web does: on the hub, ssh once (new host keys saved, changed ones refused),
 * then `herdr-core machine add --install` (copies herdr-core there when missing or old; up to 120 s).
 */
export async function machineAdd(hc: HcClient, target: string, name?: string): Promise<void> {
  if (!target || /\s/.test(target) || target.startsWith("-")) throw new Error("bad target");
  const r = await run(hc, null, sh(ADD, target, name ?? ""), { timeout: 150 });
  if (r.code !== 0) {
    let msg = errOf(r);
    try {
      const j = JSON.parse(utf8Decode(base64Decode(r.stdout)));
      msg = j?.error?.message ?? j?.message ?? msg;
    } catch {}
    throw new Error(msg);
  }
}
