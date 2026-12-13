// Ported from herdr-app src/ui/chat/attach.ts at 5772389 (same API), browser version.
// Getting things from this computer to an agent's machine: an image on the clipboard, picked files, pasted
// files, dropped files. Each one becomes a Picked { name, read() }; the caller sends it (sendBeside) and uses
// the path it landed at.
// - pickFiles / pickPhotos / takePhoto: a hidden <input type=file> (multiple), resolved with [] when cancelled.
// - fromFiles: a FileList / File[] from a paste or a drop (pasted screenshots get screenshot-<time> names).
// - clipboardHasImage / clipboardImage: the async Clipboard API (only looked at without asking when the
//   browser already allows reading the clipboard; reading it may ask once).
import type { HerdrSession } from "../core/contract";
import { screenshotName } from "./format";

/** Something picked to send. Its bytes are read when it is sent (one file at a time: a video can be large). */
export type Picked = { name: string; /** bytes, when known */ size?: number; /** something an <img> can show */ preview?: string; read(): Promise<Uint8Array> };
/** The clipboard's image is already in memory. */
export type PickedNow = Picked & { bytes: Uint8Array };

const IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif|svg)$/i;
const isImage = (f: File) => f.type.startsWith("image/") || IMAGE.test(f.name);

/** A browser File as a Picked (an image gets an object-URL preview). `name` overrides the file's own. */
export function fromFile(f: File, name = f.name): Picked {
  return { name, size: f.size, preview: isImage(f) ? URL.createObjectURL(f) : undefined, read: async () => new Uint8Array(await f.arrayBuffer()) };
}

/**
 * Files from a paste or a drop. A pasted screenshot comes as "image.png" (or nameless): it is named
 * screenshot-<time>.png like herdr-web's terminal paste (numbered when several come at once).
 */
export function fromFiles(files: FileList | File[]): Picked[] {
  const list = [...files];
  return list.map((f, i) => {
    const generic = !f.name || /^image\.\w+$/i.test(f.name);
    if (!generic) return fromFile(f);
    const ext = (f.name.split(".").pop() || f.type.split("/")[1] || "png").toLowerCase();
    return fromFile(f, screenshotName(ext).replace(`.${ext}`, `${list.length > 1 ? `-${i + 1}` : ""}.${ext}`));
  });
}

/** What a drop carried, files only (a dropped folder is skipped: `folders` counts them). Call it inside the drop handler. */
export function fromDrop(dt: DataTransfer): { picked: Picked[]; folders: number } {
  const items = [...dt.items];
  let folders = 0;
  const files: File[] = [];
  if (items.length) {
    for (const it of items) {
      if (it.kind !== "file") continue;
      const entry = it.webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        folders++;
        continue;
      }
      const f = it.getAsFile();
      if (f) files.push(f);
    }
  } else files.push(...dt.files);
  return { picked: fromFiles(files), folders };
}

/** Does a drag carry files (not text or a link)? */
export const dragHasFiles = (dt: DataTransfer | null) => !!dt && [...dt.types].includes("Files");

/** Opens the browser's file picker; [] when cancelled. */
function choose(accept?: string, capture?: string): Promise<Picked[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = !capture;
    if (accept) input.accept = accept;
    if (capture) input.setAttribute("capture", capture);
    input.style.display = "none";
    let done = false;
    const finish = (picked: Picked[]) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(picked);
    };
    input.addEventListener("change", () => finish(input.files ? [...input.files].map((f) => fromFile(f)) : []));
    input.addEventListener("cancel", () => finish([]));
    document.body.appendChild(input);
    input.click();
  });
}

export const pickFiles = () => choose();
export const pickPhotos = () => choose("image/*,video/*");
/** Phones: the camera (capture); desktops just get a picker. */
export const takePhoto = () => choose("image/*", "environment");

/** Is there an image on the clipboard? Only looked at when the browser allows it without asking. */
export async function clipboardHasImage(): Promise<boolean> {
  try {
    if (!navigator.clipboard?.read || !navigator.permissions) return false;
    const perm = await navigator.permissions.query({ name: "clipboard-read" as PermissionName });
    if (perm.state !== "granted") return false;
    const items = await navigator.clipboard.read();
    return items.some((i) => i.types.some((t) => t.startsWith("image/")));
  } catch {
    return false;
  }
}

/** The clipboard's image as a PNG named screenshot-<time>.png (the browser may ask once). */
export async function clipboardImage(): Promise<PickedNow | null> {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const type = item.types.find((t) => t.startsWith("image/"));
      if (!type) continue;
      const blob = await item.getType(type);
      const bytes = new Uint8Array(await blob.arrayBuffer());
      const ext = type === "image/png" ? "png" : type.split("/")[1]?.replace("jpeg", "jpg") || "png";
      return { name: screenshotName(ext), bytes, size: bytes.length, preview: URL.createObjectURL(blob), read: async () => bytes };
    }
    return null;
  } catch {
    return null;
  }
}

/** Above this a file does not go through terminal.put (one call, 8 MB at most): it is uploaded in pieces. */
const PUT_SMALL = 6 * 1024 * 1024;
/** The whole file is held in memory while it is sent: past this the tab may run out. */
const SEND_MAX = 500 * 1024 * 1024;

/**
 * Sends a picked file beside an agent's terminal and resolves the path it landed at.
 * Small files: session.put. Large ones: session.upload in pieces with progress, into the same folder put uses
 * (found by putting a one-byte marker there first). onProgress = fraction 0..1.
 */
export async function sendBeside(session: HerdrSession, address: string, picked: Picked, onProgress?: (done: number) => void): Promise<string> {
  if (picked.size !== undefined && picked.size > SEND_MAX) throw new Error("it is over 500 MB: too large to send from the browser (use the Files panel)");
  const bytes = await picked.read();
  if (bytes.length > SEND_MAX) throw new Error("it is over 500 MB: too large to send from the browser (use the Files panel)");
  if (bytes.length <= PUT_SMALL) return session.put(address, picked.name, bytes);
  const machine = address.includes("/") ? address.split("/")[0]! : null;
  const marker = await session.put(address, ".sacherd-upload", new Uint8Array([10]));
  const dir = marker.replace(/\/[^/]*$/, "") || "/";
  try {
    return await session.upload(machine, dir, picked.name, bytes, (sent) => onProgress?.(bytes.length ? sent / bytes.length : 1));
  } finally {
    session.remove(machine, marker).catch(() => {});
  }
}
