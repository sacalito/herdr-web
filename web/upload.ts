// Sending files to a terminal: collect what was dropped / pasted / picked, upload it to the
// terminal's machine (/api/put, /api/put-dir), then paste the paths into the terminal.
// Also the Files panel's Upload (/api/upload). Files over 100 MB (Cloudflare refuses bigger
// requests) go in 25 MB pieces: the first claims the name, the rest go to /api/append.

export type Item = { kind: "file"; file: File } | { kind: "dir"; name: string; files: { rel: string; file: File }[] };

/** What a drop carried: files, and folders walked to their files. Call it inside the drop handler. */
export async function fromDrop(dt: DataTransfer): Promise<Item[]> {
  // entries must be taken now: the DataTransfer is emptied once the handler returns
  const entries = [...dt.items].map((i) => (i.kind === "file" ? i.webkitGetAsEntry?.() : null));
  const plain = [...dt.files];
  if (!entries.some(Boolean)) return plain.map((file) => ({ kind: "file", file }));
  const items: Item[] = [];
  for (const [i, e] of entries.entries()) {
    if (!e) continue;
    if (e.isDirectory) items.push({ kind: "dir", name: e.name, files: await walk(e as FileSystemDirectoryEntry, "") });
    else {
      const f = plain[i] ?? (await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)));
      items.push({ kind: "file", file: f });
    }
  }
  return items;
}

async function walk(dir: FileSystemDirectoryEntry, prefix: string): Promise<{ rel: string; file: File }[]> {
  const reader = dir.createReader();
  const all: FileSystemEntry[] = [];
  // readEntries returns at most ~100 at a time
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
    if (!batch.length) break;
    all.push(...batch);
  }
  const out: { rel: string; file: File }[] = [];
  for (const e of all) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory) out.push(...(await walk(e as FileSystemDirectoryEntry, rel)));
    else out.push({ rel, file: await new Promise<File>((res, rej) => (e as FileSystemFileEntry).file(res, rej)) });
  }
  return out;
}

/** A pasted screenshot comes as "image.png": give it a name that says what and when. */
export function fromPaste(files: FileList): Item[] {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  return [...files].map((f, i) => {
    const generic = /^image\.\w+$/.test(f.name) || !f.name;
    const ext = f.name.split(".").pop() || f.type.split("/")[1] || "png";
    const name = generic ? `screenshot-${stamp}${files.length > 1 ? `-${i + 1}` : ""}.${ext}` : f.name;
    return { kind: "file", file: name === f.name ? f : new File([f], name, { type: f.type }) };
  });
}

function post(url: string, body: Blob | null, onProgress: (sent: number) => void): Promise<{ path: string }> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open("POST", url);
    x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => {
      let r: any = {};
      try {
        r = JSON.parse(x.responseText);
      } catch {}
      x.status === 200 && r.path ? resolve(r) : reject(new Error(r.error ?? `HTTP ${x.status}`));
    };
    x.onerror = () => reject(new Error("network error"));
    x.send(body);
  });
}

const BIG = 100 * 1000 * 1000;
const PIECE = 25 * 1024 * 1024;

/** One file to `first` (the URL that claims its name); past 100 MB in 25 MB pieces. Returns its path. */
async function putOne(first: string, machine: string, file: File, onProgress: (sent: number) => void): Promise<string> {
  if (file.size <= BIG) return (await post(first, file, onProgress)).path;
  const { path } = await post(first, file.slice(0, PIECE), onProgress);
  for (let at = PIECE; at < file.size; at += PIECE) {
    const url = `/api/append?m=${encodeURIComponent(machine)}&path=${encodeURIComponent(path)}&at=${at}`;
    await post(url, file.slice(at, at + PIECE), (s) => onProgress(at + s));
  }
  return path;
}

/** Files panel: files into `dir` on `machine` ("" = this computer), one after the other. */
export async function upload(machine: string, dir: string, files: File[], progress: (p: Progress) => void): Promise<void> {
  const total = files.reduce((n, f) => n + f.size, 0) || 1;
  let done = 0;
  for (const f of files) {
    const url = `/api/upload?m=${encodeURIComponent(machine)}&dir=${encodeURIComponent(dir)}&name=${encodeURIComponent(f.name)}`;
    await putOne(url, machine, f, (s) => progress({ label: f.name, pct: (done + s) / total }));
    done += f.size;
  }
}

export type Progress = { label: string; pct: number };

/** Uploads everything, reporting progress; returns the paths to paste, in order. */
export async function send(terminal: string, items: Item[], progress: (p: Progress) => void): Promise<string[]> {
  const total = items.reduce((n, it) => n + (it.kind === "file" ? it.file.size : it.files.reduce((m, f) => m + f.file.size, 0)), 0) || 1;
  let done = 0;
  const paths: string[] = [];
  const t = encodeURIComponent(terminal);
  const machine = terminal.includes("/") ? terminal.split("/")[0]! : "";
  for (const it of items) {
    if (it.kind === "file") {
      const label = it.file.name;
      const path = await putOne(`/api/put?t=${t}&name=${encodeURIComponent(it.file.name)}`, machine, it.file, (s) => progress({ label, pct: (done + s) / total }));
      done += it.file.size;
      paths.push(path);
    } else {
      const label = `${it.name}/`;
      progress({ label, pct: done / total });
      const dir = await post(`/api/put-dir?t=${t}&name=${encodeURIComponent(it.name)}`, null, () => {});
      for (const f of it.files) {
        await putOne(`/api/put?t=${t}&dir=${encodeURIComponent(dir.path)}&name=${encodeURIComponent(f.rel)}`, machine, f.file, (s) => progress({ label, pct: (done + s) / total }));
        done += f.file.size;
      }
      paths.push(dir.path);
    }
  }
  return paths;
}

/** A path as a shell reads it: bare when safe, else in single quotes. */
export function quote(p: string) {
  return /^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`;
}
