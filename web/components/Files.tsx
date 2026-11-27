// The Files panel: the focused pane's folder on its machine. Browse folders, view a file
// (text, images, PDF, video, audio), download any file, upload files into the folder shown,
// drag a row onto a terminal to type its path, right-click a file or folder to download (a folder
// as a zip made in /tmp on its machine) or delete it.
import { ArrowLeft, ArrowUp, Download, File as FileIcon, Folder, LocateFixed, Paperclip, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { upload } from "../upload.ts";
import { toast } from "../actions.ts";
import { ContextMenu } from "./Sidebar.tsx";

/** Drag data of a Files row: JSON {machine, path}; a pane drop types the path. */
export const PATH_DRAG = "application/x-herdr-path";

type Entry = { name: string; dir: boolean; size: number; mtime: number; link?: boolean };

const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;
const VIDEO = /\.(mp4|webm|mov|mkv)$/i;
const AUDIO = /\.(mp3|wav|ogg|m4a|flac)$/i;
const PDF = /\.pdf$/i;
const BINARY = /\.(zip|gz|tgz|xz|bz2|7z|rar|tar|iso|img|qcow2|vmdk|exe|dll|so|o|a|bin|deb|rpm|jar|class|pyc|woff2?|ttf|otf|sqlite|db|psd|xlsx?|docx?|pptx?)$/i;
const TEXT_MAX = 2 * 1024 * 1024;

const join = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const parent = (dir: string) => (dir === "/" ? "/" : dir.replace(/\/[^/]+\/?$/, "") || "/");

export function size(n: number) {
  if (n < 1024) return `${n} B`;
  const u = ["KB", "MB", "GB", "TB"];
  let i = -1;
  do {
    n /= 1024;
    i++;
  } while (n >= 1024 && i < u.length - 1);
  return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`;
}

export function FilesPanel({ machine, start, onClose }: { machine: string | null; start?: string; onClose: () => void }) {
  const [dir, setDir] = useState(start ?? "/");
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewing, setViewing] = useState<Entry | null>(null);
  const [tick, setTick] = useState(0);
  const [job, setJob] = useState<{ label: string; pct: number; error?: string; zipping?: number } | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const [menu, setMenu] = useState<{ entry: Entry; x: number; y: number } | null>(null);
  const m = machine ?? "";

  // right-click > Delete: asks first; a folder goes with everything in it
  const remove = async (e: Entry) => {
    setMenu(null);
    const path = join(dir, e.name);
    const what = e.dir ? `the folder ${path} and everything in it` : path;
    if (!confirm(`Delete ${what}${machine ? ` on ${machine}` : ""}?\nThis cannot be undone.`)) return;
    try {
      const r = await fetch(`/api/rm?m=${encodeURIComponent(m)}&path=${encodeURIComponent(path)}`, { method: "POST" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) toast(`Delete ${e.name}: ${j.error ?? `HTTP ${r.status}`}`);
    } catch (err: any) {
      toast(`Delete ${e.name}: ${err.message}`);
    }
    setTick((n) => n + 1);
  };

  // right-click a folder > Download: zip it in /tmp on its machine (detached), wait, then download the zip
  const zipFolder = async (e: Entry) => {
    setMenu(null);
    const label = `${e.name}.zip`;
    setJob({ label, pct: 0, zipping: 0 });
    try {
      const r = await fetch(`/api/zip?m=${encodeURIComponent(m)}&path=${encodeURIComponent(join(dir, e.name))}`, { method: "POST" });
      const { zip, error } = await r.json();
      if (!zip) throw new Error(error ?? `HTTP ${r.status}`);
      for (;;) {
        await new Promise((res) => setTimeout(res, 1000));
        const st = await (await fetch(`/api/zip?m=${encodeURIComponent(m)}&zip=${encodeURIComponent(zip)}`)).json();
        if (st.error) throw new Error(st.error);
        if (st.done) break;
        setJob({ label, pct: 0, zipping: st.bytes ?? 0 });
      }
      setJob(null);
      const a = document.createElement("a");
      a.href = url(zip, true);
      a.click();
    } catch (err: any) {
      setJob({ label, pct: 0, error: err.message, zipping: 0 });
      setTimeout(() => setJob(null), 6000);
    }
  };

  // Upload: the picked files into the folder shown (name-2.ext on a clash), then refresh
  const send = async (files: File[]) => {
    if (!files.length) return;
    setJob({ label: "", pct: 0 });
    try {
      await upload(m, dir, files, (p) => setJob(p));
      setJob(null);
    } catch (e: any) {
      setJob({ label: "", pct: 0, error: e.message });
      setTimeout(() => setJob(null), 6000);
    }
    setTick((n) => n + 1);
  };
  const url = (path: string, download = false) => `/api/file?m=${encodeURIComponent(m)}&path=${encodeURIComponent(path)}${download ? "&download=1" : ""}`;

  // follow the focused pane: its machine and folder
  useEffect(() => {
    setDir(start ?? "/");
    setViewing(null);
  }, [machine, start]);

  useEffect(() => {
    let stop = false;
    setEntries(null);
    setError(null);
    fetch(`/api/ls?m=${encodeURIComponent(m)}&path=${encodeURIComponent(dir)}`)
      .then((r) => r.json())
      .then((j) => {
        if (stop) return;
        if (j.error) setError(j.error);
        else {
          setEntries(j.entries);
          if (j.path && j.path !== dir) setDir(j.path);
        }
      })
      .catch((e) => !stop && setError(e.message));
    return () => {
      stop = true;
    };
  }, [m, dir, tick]);

  return (
    <aside className="files">
      <div className="files-head">
        {viewing ? (
          <>
            <button className="icon-btn" title="Back to the folder" onClick={() => setViewing(null)}><ArrowLeft size={15} /></button>
            <span className="files-path truncate" title={join(dir, viewing.name)}><bdi>{viewing.name}</bdi></span>
            <a className="icon-btn" title="Download" href={url(join(dir, viewing.name), true)}><Download size={15} /></a>
          </>
        ) : (
          <>
            <button className="icon-btn" title="Up" onClick={() => setDir(parent(dir))} disabled={dir === "/"}><ArrowUp size={15} /></button>
            <span className="files-path truncate" title={dir}><bdi>{machine ? `${machine}:` : ""}{dir}</bdi></span>
            {start && start !== dir && <button className="icon-btn" title="Back to the pane's folder" onClick={() => setDir(start)}><LocateFixed size={14} /></button>}
            <button className="icon-btn" title={`Upload files to ${dir}`} onClick={() => picker.current?.click()} disabled={!!job && !job.error}><Paperclip size={14} /></button>
            <input
              ref={picker}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                const files = [...(e.target.files ?? [])];
                e.target.value = "";
                send(files);
              }}
            />
            <button className="icon-btn" title="Refresh" onClick={() => setTick((n) => n + 1)}><RefreshCw size={14} /></button>
          </>
        )}
        <button className="icon-btn" title="Close" onClick={onClose}><X size={15} /></button>
      </div>
      {viewing ? (
        <Viewer entry={viewing} src={url(join(dir, viewing.name))} download={url(join(dir, viewing.name), true)} />
      ) : (
        <div className="files-list">
          {error && <div className="files-note error">{error}</div>}
          {!entries && !error && <div className="files-note">Loading…</div>}
          {entries?.length === 0 && <div className="files-note">Empty folder.</div>}
          {entries?.map((e) => (
            <div
              key={e.name}
              className={`file-row${e.name.startsWith(".") ? " hidden-file" : ""}`}
              onClick={() => (e.dir ? setDir(join(dir, e.name)) : setViewing(e))}
              onContextMenu={(ev) => {
                ev.preventDefault();
                setMenu({ entry: e, x: Math.min(ev.clientX, window.innerWidth - 200), y: Math.min(ev.clientY, window.innerHeight - 80) });
              }}
              draggable
              title="Drag onto a terminal to type its path"
              onDragStart={(ev) => {
                ev.dataTransfer.setData(PATH_DRAG, JSON.stringify({ machine: m, path: join(dir, e.name) }));
                ev.dataTransfer.setData("text/plain", join(dir, e.name));
                ev.dataTransfer.effectAllowed = "copy";
              }}
            >
              {e.dir ? <Folder size={14} className="file-ico dir" /> : <FileIcon size={14} className="file-ico" />}
              <span className="flex1 truncate">{e.name}</span>
              {!e.dir && <span className="file-size">{size(e.size)}</span>}
              {!e.dir && (
                <a className="file-dl" title="Download" href={url(join(dir, e.name), true)} onClick={(ev) => ev.stopPropagation()}>
                  <Download size={13} />
                </a>
              )}
            </div>
          ))}
        </div>
      )}
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)}>
          {menu.entry.dir ? (
            <button className="menu-row plain" onClick={() => zipFolder(menu.entry)} disabled={!!job && !job.error}><Download size={13} /><span className="flex1">Download as zip</span></button>
          ) : (
            <a className="menu-row plain" href={url(join(dir, menu.entry.name), true)} onClick={() => setMenu(null)}><Download size={13} /><span className="flex1">Download</span></a>
          )}
          <button className="menu-row danger" onClick={() => remove(menu.entry)}><Trash2 size={13} /><span className="flex1">Delete</span></button>
        </ContextMenu>
      )}
      {job && (
        <div className={`upload${job.error ? " failed" : ""}`}>
          {job.error
            ? `${job.zipping !== undefined ? "Not zipped" : "Not uploaded"}: ${job.error}`
            : job.zipping !== undefined
              ? `Zipping ${job.label} · ${size(job.zipping)}`
              : `Uploading ${job.label} · ${Math.round(job.pct * 100)}%`}
          {!job.error && job.zipping === undefined && <div className="upload-bar" style={{ width: `${Math.round(job.pct * 100)}%` }} />}
        </div>
      )}
    </aside>
  );
}

function Viewer({ entry, src, download }: { entry: Entry; src: string; download: string }) {
  const [text, setText] = useState<string | null>(null);
  const [binary, setBinary] = useState(false);
  const name = entry.name;
  const kind = IMAGE.test(name) ? "image" : VIDEO.test(name) ? "video" : AUDIO.test(name) ? "audio" : PDF.test(name) ? "pdf" : BINARY.test(name) || entry.size > TEXT_MAX ? "none" : "text";

  useEffect(() => {
    if (kind !== "text") return;
    let stop = false;
    setText(null);
    setBinary(false);
    fetch(src)
      .then((r) => r.arrayBuffer())
      .then((buf) => {
        if (stop) return;
        const bytes = new Uint8Array(buf);
        // a NUL in the first 8 KB: not text
        if (bytes.subarray(0, 8192).includes(0)) return setBinary(true);
        setText(new TextDecoder().decode(bytes));
      })
      .catch(() => !stop && setBinary(true));
    return () => {
      stop = true;
    };
  }, [src, kind]);

  const none = (
    <div className="files-note">
      No preview for this file ({size(entry.size)}).
      <a className="btn solid dl-btn" href={download}><Download size={14} />Download</a>
    </div>
  );
  return (
    <div className="viewer">
      {kind === "image" && <img src={src} alt={name} />}
      {kind === "video" && <video src={src} controls />}
      {kind === "audio" && <audio src={src} controls />}
      {kind === "pdf" && <iframe src={src} title={name} />}
      {kind === "none" && none}
      {kind === "text" && (binary ? none : text === null ? <div className="files-note">Loading…</div> : <pre className="text-view">{text}</pre>)}
    </div>
  );
}
