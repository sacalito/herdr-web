// Ported from herdr-app src/ui/chat/Composer.tsx at the 2026-12-22 send-now change (same export and props), DOM version.
// The message box: multiline text, Send, Stop while the agent works, attachments, and the helpers around
// typing: the slash menu (built-ins + the agent's own commands and skills), @file completion from its folder,
// the prompt history and saved snippets.
// An attachment (picked, pasted, dropped) is sent to the agent's machine right away (sendBeside: session.put,
// large files in pieces) and shows as a chip; its path is added after the text when the message is sent.
// A sent message goes to the outbox (store.ts): it is on screen at once and the box is free again. A failed
// send stays there as a bubble with Retry, so it never comes back over what was typed since.
//
// Desktop keys (in the box):
//   Enter = send, Shift+Enter = new line, Ctrl/Cmd+Enter while working = stop and send this instead.
//   "/" at the start = commands, "@" = files. ArrowUp/Down move, Tab/Enter fill, Esc closes the list;
//   Enter on a command typed in full sends it.
//   ArrowUp on an empty box (or on a recalled one) = earlier sent messages, ArrowDown = back.
//   Esc on an empty box while a prompt is open = the keyboard goes back to the prompt card (1-9 / Esc).
// Outside the box: "/" anywhere in this chat (not in a text field) = focus the box and start a command.
// Files: the paperclip, a paste (screenshots are renamed screenshot-<time>.png), or a drop anywhere on the
// chat (the nearest `[data-chat-drop]` / `.chat-view` around the composer, else the composer itself).
import { ArrowUp, BookMarked, BookmarkPlus, Camera, ClipboardPaste, CornerDownLeft, Eraser, File as FileIcon, Folder, History, Image as ImageIcon, Paperclip, Plus, RotateCw, Square, Trash2, Undo2, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent as ReactClipboardEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ChatFeed, FileEntry, HerdrSession, SlashCommand } from "../core/contract";
import { getDraft, setDraft, useDraft } from "./drafts";
import { quote } from "./format";
import * as haptics from "./haptics";
import { Spinner, Tap } from "./kit";
import { confirm, overlayOpen, sheet, toast } from "./overlay";
import { clipboardHasImage, clipboardImage, dragHasFiles, fromDrop, fromFiles, pickFiles, pickPhotos, sendBeside, takePhoto, type Picked } from "./attach";
import { SLASH_COMMANDS, clearRunning, openResume, resumeQuery, setRunning, slashCommand } from "./commands";
import { machineOf } from "./context";
import { draftSent, draftTyped, useInputSync } from "./input-sync";
import type { ChatKey } from "./key";
import { PickSheet, pickSheetOpen } from "./PickSheet";
import { loadHistory, loadSnippets, nextChipId, removeSnippet, saveSnippet, sendMessage, setChips, useChips, useHistory, useSnippets, type Chip } from "./store";
import "./composer.css";
import "./promptcard.css";

// the agent's commands and its folders' listings, fetched once per chat (per host + address)
const commandCache = new Map<ChatKey, SlashCommand[]>();
/** what each chip was made from, so a failed upload can be tried again (chip id -> picked) */
const pickedOf = new Map<number, Picked>();
const LINK_WAIT_MS = 30_000;

/** Resolves once the session is connected (at once when it is), false after `ms` without it. */
function whenConnected(session: HerdrSession, ms = LINK_WAIT_MS): Promise<boolean> {
  if (session.state.kind === "connected") return Promise.resolve(true);
  return new Promise((done) => {
    const off = session.subscribe(() => {
      if (session.state.kind !== "connected") return;
      clearTimeout(timer);
      off();
      done(true);
    });
    const timer = setTimeout(() => (off(), done(false)), ms);
  });
}
const commandPending = new Set<ChatKey>();
const lsCache = new Map<string, FileEntry[]>();
const lsPending = new Set<string>();

/** "@src/ro" at the end of the text -> { dir: "src/", prefix: "ro" }; null when no @ is being typed. */
function atToken(text: string): { dir: string; prefix: string; start: number } | null {
  const m = /(?:^|\s)@([^\s@]*)$/.exec(text);
  if (!m) return null;
  const typed = m[1]!;
  const cut = typed.lastIndexOf("/") + 1;
  return { dir: typed.slice(0, cut), prefix: typed.slice(cut).toLowerCase(), start: text.length - typed.length };
}

type Suggestion = { key: string; name: string; hint?: string; badge?: string; dir?: boolean; fill: string };

/** Built-ins first known to the app, then the agent's own list (which may name the same ones): one row each. */
function allCommands(known: SlashCommand[] | undefined): SlashCommand[] {
  const out = new Map<string, SlashCommand>();
  // the agent's list names them without the "/" (clear, compact, a skill's folder name)
  for (const c of known ?? []) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    if (!out.has(name.toLowerCase())) out.set(name.toLowerCase(), { ...c, name });
  }
  for (const c of SLASH_COMMANDS) if (!out.has(c.name)) out.set(c.name, { name: c.name, description: c.hint, source: "builtin" });
  return [...out.values()];
}

/** Commands for what is typed: names starting with it first, then names containing it, then descriptions. */
function matchCommands(all: SlashCommand[], typed: string): SlashCommand[] {
  const q = typed.slice(1);
  if (!q) return all;
  const starts: SlashCommand[] = [];
  const inName: SlashCommand[] = [];
  const inText: SlashCommand[] = [];
  for (const c of all) {
    const name = c.name.toLowerCase();
    if (name.startsWith(typed)) starts.push(c);
    else if (name.includes(q)) inName.push(c);
    else if (q.length > 2 && c.description?.toLowerCase().includes(q)) inText.push(c);
  }
  // the one typed in full stays first: Enter then sends it
  starts.sort((a, b) => Number(b.name.toLowerCase() === typed) - Number(a.name.toLowerCase() === typed));
  return [...starts, ...inName, ...inText];
}

const isTextField = (el: Element | null) => !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable);
const chatRootOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-chat-drop], .chat-view");
const coarse = () => typeof matchMedia !== "undefined" && matchMedia("(pointer: coarse)").matches;
const revoke = (c: Chip) => c.preview?.startsWith("blob:") && URL.revokeObjectURL(c.preview);

const SuggestRow = memo(function SuggestRow({ c, i, active, onPick, onHover }: { c: Suggestion; i: number; active: boolean; onPick: (c: Suggestion) => void; onHover: (i: number) => void }) {
  return (
    <div
      data-row={i}
      role="option"
      aria-selected={active}
      className={`chat-suggest-row${active ? " active" : ""}`}
      // the box keeps the keyboard
      onMouseDown={(e) => e.preventDefault()}
      onMouseMove={() => !active && onHover(i)}
      onClick={() => onPick(c)}
      title={c.hint ? `${c.name}: ${c.hint}` : c.name}
    >
      {c.dir !== undefined && (c.dir ? <Folder size={15} color="var(--accent)" /> : <FileIcon size={15} color="var(--muted)" />)}
      <span className="chat-suggest-name">{c.name}</span>
      <span className="chat-suggest-hint">{c.hint ?? ""}</span>
      {!!c.badge && <span className={`chat-suggest-badge ${c.badge}`}>{c.badge}</span>}
    </div>
  );
});

export function Composer({ session, feed, address, chatKey, working, promptOpen, placeholder = "Message", feedKey, folder, onSent }: { session: HerdrSession; feed: ChatFeed; address: string; /** this host's agent (key.ts) */ chatKey: ChatKey; working: boolean; /** a menu is open on the agent: Send says "no, do this instead" */ promptOpen: boolean; placeholder?: string; /** what the conversation looks like now (a slash command shows as running until it changes) */ feedKey: string; /** the agent's folder, absolute (for @file) */ folder?: string; onSent?: () => void }) {
  const text = useDraft(chatKey);
  const chips = useChips(chatKey);
  const history = useHistory(chatKey);
  const snippets = useSnippets();
  const [canPaste, setCanPaste] = useState(false);
  const [picker, setPicker] = useState<"history" | "snippets" | null>(null);
  const machine = machineOf(address);
  const root = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  // the draft and the agent's input box in the terminal, both ways
  useInputSync(session, feed, address, chatKey);

  useEffect(() => {
    loadHistory(chatKey);
    loadSnippets();
  }, [chatKey]);

  // the box grows with its text (one line up to about ten), then scrolls
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(40, Math.min(240, el.scrollHeight))}px`;
  }, [text]);

  // an image on the clipboard: offer it (looked at when the tab comes forward and when the box gets focus;
  // only where the browser lets the page read the clipboard without asking)
  const pasted = useRef(false);
  const lookAtClipboard = useCallback(() => {
    clipboardHasImage().then((has) => setCanPaste(has && !pasted.current));
  }, []);
  useEffect(() => {
    lookAtClipboard();
    const onFront = () => {
      if (document.visibilityState !== "visible") return;
      pasted.current = false;
      lookAtClipboard();
    };
    window.addEventListener("focus", onFront);
    document.addEventListener("visibilitychange", onFront);
    return () => {
      window.removeEventListener("focus", onFront);
      document.removeEventListener("visibilitychange", onFront);
    };
  }, [lookAtClipboard]);

  // An attachment is sent to the agent's machine right away and stays a chip. Its path is NOT typed into the
  // box (typing next to it used to land inside the path): the paths are added after the text when it is sent.
  // The upload waits for the link (30 s) and tries once more after a failure. A chip that still fails stays red,
  // blocks Send, and a click tries it again (2026-12-18: a failed photo was dropped by Send and only the words went).
  const upload = useCallback(
    async (id: number, p: Picked) => {
      const progress = (done: number) => setChips(chatKey, (c) => c.map((x) => (x.id === id ? { ...x, progress: done } : x)));
      const once = async () => {
        if (!(await whenConnected(session))) throw new Error("not connected to the machine");
        return sendBeside(session, address, p, progress);
      };
      try {
        let path: string;
        try {
          path = await once();
        } catch {
          path = await once();
        }
        setChips(chatKey, (c) => c.map((x) => (x.id === id ? { ...x, path: quote(path), progress: undefined } : x)));
        pickedOf.delete(id);
        haptics.success();
      } catch (e) {
        setChips(chatKey, (c) => c.map((x) => (x.id === id ? { ...x, failed: true, progress: undefined } : x)));
        toast(`Send ${p.name}: ${e instanceof Error ? e.message : String(e)}. Click it to try again.`);
      }
    },
    [session, address, chatKey],
  );

  const add = useCallback(
    async (picked: Picked[]) => {
      for (const p of picked) {
        const id = nextChipId();
        pickedOf.set(id, p);
        setChips(chatKey, (c) => [...c, { id, name: p.name, preview: p.preview }]);
        await upload(id, p);
      }
    },
    [upload, chatKey],
  );

  const retryChip = (chip: Chip) => {
    const p = pickedOf.get(chip.id);
    if (!p) return toast(`${chip.name} cannot be sent again: remove it and add it once more`);
    setChips(chatKey, (c) => c.map((x) => (x.id === chip.id ? { ...x, failed: undefined } : x)));
    void upload(chip.id, p);
  };
  const addRef = useRef(add);
  addRef.current = add;

  const run = async (what: string, pick: () => Promise<Picked[]>) => {
    try {
      await add(await pick());
    } catch (e) {
      toast(`${what}: ${e instanceof Error ? e.message : String(e)}`);
    }
    box.current?.focus();
  };

  const paste = () =>
    run("Paste", async () => {
      const img = await clipboardImage();
      // used: the pill stays away until the tab comes forward again (when something new may have been copied)
      pasted.current = true;
      setCanPaste(false);
      if (!img) throw new Error("There is no image on the clipboard (or the browser did not allow reading it: press Ctrl+V in the box)");
      return [img];
    });

  // a drop anywhere on the chat: the files become chips (a dropped folder is not sent from here)
  useEffect(() => {
    const own = root.current;
    if (!own) return;
    const zone = chatRootOf(own) ?? own;
    let depth = 0;
    const off = () => {
      depth = 0;
      zone.classList.remove("chat-drop-active");
    };
    const enter = (e: DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      depth++;
      zone.dataset.dropLabel = "Drop to attach to this message";
      zone.classList.add("chat-drop-active");
    };
    const over = (e: DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    };
    const leave = (e: DragEvent) => {
      if (!dragHasFiles(e.dataTransfer)) return;
      e.stopPropagation();
      if (--depth <= 0) off();
    };
    const drop = (e: DragEvent) => {
      if (!e.dataTransfer || !dragHasFiles(e.dataTransfer)) return;
      e.preventDefault();
      e.stopPropagation();
      off();
      const { picked, folders } = fromDrop(e.dataTransfer);
      if (folders) toast(`${folders === 1 ? "A folder is" : "Folders are"} not sent from the chat: drop its files, or drop it on the terminal`, "info");
      if (picked.length) void addRef.current(picked);
      box.current?.focus();
    };
    zone.addEventListener("dragenter", enter);
    zone.addEventListener("dragover", over);
    zone.addEventListener("dragleave", leave);
    zone.addEventListener("drop", drop);
    window.addEventListener("dragend", off);
    return () => {
      off();
      zone.removeEventListener("dragenter", enter);
      zone.removeEventListener("dragover", over);
      zone.removeEventListener("dragleave", leave);
      zone.removeEventListener("drop", drop);
      window.removeEventListener("dragend", off);
    };
  }, []);

  // "/" anywhere in this chat (not in a text field): the box gets the keyboard, with a "/" when it is empty
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
      const own = root.current;
      const el = box.current;
      if (!own || !el || overlayOpen() || pickSheetOpen() || isTextField(document.activeElement)) return;
      if (typeof own.checkVisibility === "function" && !own.checkVisibility({ visibilityProperty: true } as CheckVisibilityOptions)) return;
      const a = document.activeElement;
      const zone = chatRootOf(own) ?? own.parentElement;
      if (a && a !== document.body) {
        if (!zone?.contains(a)) return;
      } else if ([...document.querySelectorAll<HTMLElement>(".chat-composer")].find((c) => c.checkVisibility?.({ visibilityProperty: true } as CheckVisibilityOptions) ?? c.offsetParent !== null) !== own) return;
      e.preventDefault();
      if (!getDraft(chatKey)) {
        setDraft(chatKey, "/");
        draftTyped(chatKey);
      }
      el.focus();
      requestAnimationFrame(() => el.setSelectionRange(el.value.length, el.value.length));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [chatKey]);

  // Rewind = Esc twice, Claude Code's own way back to an earlier point of the conversation
  const rewind = async () => {
    if (!(await confirm({ title: "Rewind the conversation?", message: "Presses Esc twice on the agent: Claude Code then lets you go back to an earlier message. Finish picking it in the terminal.", confirm: "Rewind" }))) return;
    session.keys(address, ["esc", "esc"]).catch((e) => toast(`Rewind: ${e instanceof Error ? e.message : String(e)}`));
  };

  // a slash command goes as typed; it shows as "Running /x…" until the conversation changes
  // (herdr-web: no phone notifications to take away on /clear)
  const runCommand = (command: string, body: string) => {
    setRunning(address, `Running ${command}…`, feedKey);
    session.send(address, body).catch((e) => {
      clearRunning(address);
      toast(`${command}: ${e instanceof Error ? e.message : String(e)}`);
    });
  };

  const clearChat = async () => {
    if (!(await confirm({ title: "Clear the conversation?", message: "Sends /clear: the agent starts a new conversation. The old one stays in /resume.", confirm: "Clear" }))) return;
    haptics.bump();
    runCommand("/clear", "/clear");
    onSent?.();
  };

  const more = () =>
    sheet({
      title: "Add",
      message: "A file is sent to this agent's machine; its path goes at the end of your message. You can also paste or drop files here.",
      actions: [
        { label: "Files", icon: Paperclip, onPress: () => void run("Files", pickFiles) },
        { label: "Photos and videos", icon: ImageIcon, onPress: () => void run("Photos", pickPhotos) },
        ...(coarse() ? [{ label: "Take a photo", icon: Camera, onPress: () => void run("Camera", takePhoto) }] : []),
        { label: "Paste image", icon: ClipboardPaste, hint: "Ctrl+V", onPress: () => void paste() },
        { label: "Prompt history", icon: History, hint: history.length ? String(history.length) : "↑", onPress: () => setPicker("history") },
        { label: "Snippets", icon: BookMarked, hint: snippets.length ? String(snippets.length) : undefined, onPress: () => setPicker("snippets") },
        { label: "Rewind", icon: Undo2, hint: "esc esc", onPress: () => void rewind() },
        { label: "Clear", icon: Eraser, hint: "/clear", onPress: () => void clearChat() },
      ],
    });

  const removeChip = (chip: Chip) => {
    revoke(chip);
    pickedOf.delete(chip.id);
    setChips(chatKey, (c) => c.filter((x) => x.id !== chip.id));
  };

  const uploading = chips.some((c) => !c.path && !c.failed);
  // a failed attachment is never dropped by Send: click it to try again, or remove it
  const failed = chips.some((c) => c.failed);
  const paths = chips.flatMap((c) => (c.path ? [c.path] : []));
  const canSend = (text.trim().length > 0 || paths.length > 0) && !uploading && !failed;

  /** The message as it goes out: the words first, then the attachments' paths (already quoted) on their own line. */
  const compose = () => [text.trim(), paths.join(" ")].filter(Boolean).join("\n");
  const histPos = useRef(-1);
  const clear = () => {
    draftSent(chatKey);
    setDraft(chatKey, "");
    for (const c of chips) {
      revoke(c);
      pickedOf.delete(c.id);
    }
    setChips(chatKey, () => []);
    histPos.current = -1;
  };

  const send = () => {
    if (!canSend) return;
    // /resume is the app's own picker: nothing is sent until a session is chosen
    const resume = resumeQuery(text);
    if (resume !== null && !paths.length) {
      haptics.tap();
      setDraft(chatKey, "");
      return openResume(address, resume);
    }
    const body = compose();
    // the typed words alone, when attachment paths follow them: the transcript may show the paths as images
    const words = paths.length ? text.trim() : undefined;
    haptics.bump();
    clear();
    const command = paths.length || promptOpen ? null : slashCommand(body);
    if (command) runCommand(command, body);
    else void sendMessage(session, chatKey, body, { busy: working, viaPrompt: promptOpen, words });
    onSent?.();
  };

  const stop = () => {
    haptics.warn();
    session.interrupt(address).catch((e) => toast(`Stop: ${e instanceof Error ? e.message : String(e)}`));
  };

  // "Stop and send this instead": the turn is interrupted, then the message goes as a fresh prompt
  const instead = async () => {
    if (!canSend) return;
    const body = compose();
    const words = paths.length ? text.trim() : undefined;
    haptics.warn();
    clear();
    onSent?.();
    try {
      await session.interrupt(address);
      await new Promise((r) => setTimeout(r, 500));
    } catch (e) {
      toast(`Stop: ${e instanceof Error ? e.message : String(e)}`);
    }
    void sendMessage(session, chatKey, body, { busy: false, words });
  };

  // -- suggestions: "/" = built-ins + the agent's commands and skills; "@" = files in its folder
  const slash = /^\/[\w:.-]*$/.test(text) ? text.toLowerCase() : null;
  const at = useMemo(() => (slash === null ? atToken(text) : null), [text, slash]);
  const [, bump] = useState(0);
  useEffect(() => {
    if (slash === null || commandCache.has(chatKey) || commandPending.has(chatKey)) return;
    commandPending.add(chatKey);
    bump((n) => n + 1);
    session.commands(address).then(
      (l) => (commandPending.delete(chatKey), commandCache.set(chatKey, l), bump((n) => n + 1)),
      () => (commandPending.delete(chatKey), bump((n) => n + 1)),
    );
  }, [slash, session, address, chatKey]);
  const lsKey = at && folder ? `${chatKey}\n${at.dir}` : null;
  useEffect(() => {
    if (!lsKey || !at || !folder || lsCache.has(lsKey) || lsPending.has(lsKey)) return;
    lsPending.add(lsKey);
    bump((n) => n + 1);
    session.ls(machine, `${folder}/${at.dir}`.replace(/\/+$/, "") || "/").then(
      (l) => (lsPending.delete(lsKey), lsCache.set(lsKey, l), bump((n) => n + 1)),
      () => (lsPending.delete(lsKey), bump((n) => n + 1)),
    );
  }, [lsKey, at, folder, session, machine]);

  const commands = slash !== null ? commandCache.get(chatKey) : undefined;
  const files = lsKey ? lsCache.get(lsKey) : undefined;
  const suggestions = useMemo<Suggestion[]>(() => {
    if (slash !== null) {
      const found = matchCommands(allCommands(commands), slash);
      // only the one typed in full is left: nothing to suggest, Enter sends it
      if (found.length === 1 && found[0]!.name.toLowerCase() === slash) return [];
      return found.map((c) => ({ key: c.name, name: c.name, hint: c.description, badge: c.source === "builtin" ? undefined : c.source, fill: c.name === "/resume" || c.name === "/model" ? `${c.name} ` : c.name }));
    }
    if (at && files)
      return [...files]
        .filter((e) => e.name.toLowerCase().startsWith(at.prefix) && (at.prefix || !e.name.startsWith(".")))
        .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name))
        .slice(0, 60)
        .map((e) => ({ key: e.path, name: e.dir ? `${e.name}/` : e.name, dir: e.dir, fill: `${text.slice(0, at.start)}${at.dir}${e.name}${e.dir ? "/" : " "}` }));
    return [];
  }, [slash, commands, at, files, text]);
  const loadingList = (slash !== null && commandPending.has(chatKey)) || (!!lsKey && lsPending.has(lsKey) && !files);

  const [sel, setSel] = useState(0);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => setSel(0), [slash, at?.dir, at?.prefix]);
  const open = (suggestions.length > 0 || loadingList) && dismissed !== text;
  const selAt = Math.min(sel, Math.max(0, suggestions.length - 1));
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>(`[data-row="${selAt}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, selAt]);

  const fill = useCallback(
    (c: Suggestion) => {
      setDraft(chatKey, c.fill);
      draftTyped(chatKey);
      const el = box.current;
      if (el) {
        el.focus();
        requestAnimationFrame(() => el.setSelectionRange(c.fill.length, c.fill.length));
      }
    },
    [chatKey],
  );

  const setText = (v: string) => {
    setDraft(chatKey, v);
    draftTyped(chatKey);
  };

  const recall = (v: string) => {
    setText(v);
    const el = box.current;
    if (el) requestAnimationFrame(() => el.setSelectionRange(v.length, v.length));
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    if (open && suggestions.length) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const by = e.key === "ArrowDown" ? 1 : -1;
        setSel((s) => (Math.min(s, suggestions.length - 1) + by + suggestions.length) % suggestions.length);
        return;
      }
      if ((e.key === "Tab" && !e.shiftKey) || (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
        const c = suggestions[selAt]!;
        e.preventDefault();
        // a command typed in full: Enter sends it (Tab leaves it)
        if (e.key === "Enter" && c.fill.trim() === text.trim()) return send();
        return fill(c);
      }
    }
    if (open && e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setDismissed(text);
      return;
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      if ((e.ctrlKey || e.metaKey) && working && !promptOpen) return void instead();
      return send();
    }
    // the history: ArrowUp on an empty box, or on one that holds a recalled message with the caret at its start
    if (e.key === "ArrowUp" && history.length && !e.shiftKey) {
      const recalled = histPos.current >= 0 && text === history[histPos.current];
      if (!text || (recalled && el.selectionStart === 0 && el.selectionEnd === 0) || (recalled && !text.includes("\n"))) {
        e.preventDefault();
        histPos.current = Math.min(history.length - 1, (recalled ? histPos.current : -1) + 1);
        return recall(history[histPos.current]!);
      }
    }
    if (e.key === "ArrowDown" && histPos.current >= 0 && text === history[histPos.current] && !e.shiftKey) {
      if (el.selectionStart === text.length || !text.includes("\n")) {
        e.preventDefault();
        histPos.current--;
        return recall(histPos.current >= 0 ? history[histPos.current]! : "");
      }
    }
    if (e.key === "Escape" && promptOpen && !text) {
      // the keyboard goes back to the prompt card (1-9 / Esc)
      e.preventDefault();
      el.blur();
    }
  };

  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...e.clipboardData.items].flatMap((i) => (i.kind === "file" ? [i.getAsFile()].filter((f): f is File => !!f) : []));
    if (!files.length) return;
    e.preventDefault();
    pasted.current = true;
    setCanPaste(false);
    void add(fromFiles(files));
  };

  // while the agent works Stop is always there; with something to send, Send (it queues) sits beside it
  const hasContent = text.trim().length > 0 || chips.length > 0;
  const placeholderNow = working ? "Message to queue…" : placeholder;

  return (
    <div className="chat-composer" ref={root}>
      {canPaste && (
        <Tap className="chat-composer-pill" onPress={() => void paste()}>
          <ClipboardPaste size={15} color="var(--accent)" />
          <span>Paste image</span>
        </Tap>
      )}
      {working && canSend && !promptOpen && (
        <Tap className="chat-composer-pill" onPress={() => void instead()} label="Stop the agent and send this message instead" title="Ctrl+Enter">
          <CornerDownLeft size={14} color="var(--working)" />
          <span>Stop and send this instead</span>
        </Tap>
      )}
      {open && (
        <div className="chat-suggest" role="listbox" aria-label={slash !== null ? "Commands" : "Files"}>
          <div className="chat-suggest-list" ref={list}>
            {suggestions.map((c, i) => (
              <SuggestRow key={c.key} c={c} i={i} active={i === selAt} onPick={fill} onHover={setSel} />
            ))}
            {loadingList && (
              <div className="chat-suggest-loading">
                <Spinner size={13} color="var(--dim)" />
                <span>{slash !== null ? "Loading the agent's commands and skills…" : "Listing the folder…"}</span>
              </div>
            )}
          </div>
          <div className="chat-composer-keys chat-suggest-keys">
            <kbd>↑</kbd> <kbd>↓</kbd> move · <kbd>Tab</kbd> fill · <kbd>Enter</kbd> {suggestions[selAt] && suggestions[selAt].fill.trim() === text.trim() ? "send" : "fill"} · <kbd>Esc</kbd> close
          </div>
        </div>
      )}
      <div className="chat-composer-box">
        {chips.length > 0 && (
          <div className="chat-chips">
            {chips.map((c) => (
              <div key={c.id} className={`chat-chip${c.preview ? "" : " file"}${c.failed ? " failed" : ""}`} title={c.failed ? `${c.name}: not sent, click to try again` : c.path ?? c.name}>
                {c.preview ? (
                  <img src={c.preview} alt="" draggable={false} />
                ) : (
                  <>
                    <FileIcon size={18} color="var(--muted)" />
                    <span className="chat-chip-name">{c.name}</span>
                  </>
                )}
                {c.failed && (
                  <button type="button" className="chat-chip-busy" onClick={() => retryChip(c)} aria-label={`Send ${c.name} again`}>
                    <RotateCw size={20} color="var(--foreground)" />
                  </button>
                )}
                {!c.path && !c.failed && <div className="chat-chip-busy">{c.progress === undefined ? <Spinner size={18} color="var(--foreground)" /> : <span className="chat-chip-pct">{Math.round(c.progress * 100)}%</span>}</div>}
                <button type="button" className="chat-chip-x" onClick={() => removeChip(c)} aria-label={`Remove ${c.name}`} title="Remove">
                  <X size={12} color="#fff" strokeWidth={3} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="chat-composer-row">
          <Tap className="chat-composer-round" onPress={more} scale={0.88} label="Add: attachments, history, snippets" title="Add: files, history, snippets, rewind, clear">
            <Plus size={22} color="var(--muted)" strokeWidth={2.1} />
          </Tap>
          <Tap className="chat-composer-round small" onPress={() => void run("Files", pickFiles)} scale={0.88} label="Attach files" title="Attach files (or paste / drop them here)">
            <Paperclip size={18} color="var(--muted)" />
          </Tap>
          <textarea
            ref={box}
            className="chat-composer-input"
            rows={1}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              if (dismissed !== null) setDismissed(null);
            }}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            onFocus={lookAtClipboard}
            placeholder={placeholderNow}
            spellCheck
            aria-label="Message"
            aria-autocomplete="list"
            aria-expanded={open}
          />
          {!hasContent && !working && history.length > 0 && (
            <Tap className="chat-composer-round small" onPress={() => setPicker("history")} scale={0.88} label="Prompt history" title="Prompt history (↑ in the box recalls the last one)">
              <History size={18} color="var(--dim)" />
            </Tap>
          )}
          {working && (
            <Tap className={`chat-composer-round chat-composer-stop${hasContent ? " soft" : ""}`} onPress={stop} scale={0.88} label="Stop" title="Stop the agent (interrupt)">
              <Square size={14} fill="currentColor" color="currentColor" />
            </Tap>
          )}
          {(!working || hasContent) && (
            <Tap className={`chat-composer-round chat-composer-send${canSend ? " on" : ""}`} onPress={send} disabled={!canSend} scale={0.88} label={working ? "Queue message" : "Send"} title={working ? "Queue (Enter)" : "Send (Enter)"}>
              {uploading ? <Spinner size={16} color="var(--muted)" /> : <ArrowUp size={20} strokeWidth={2.6} />}
            </Tap>
          )}
        </div>
      </div>
      {picker === "history" && (
        <PickSheet
          title="Prompt history"
          searchable
          empty="What you send to this agent shows up here, newest first (the last 50, kept in this browser)."
          rows={history.map((h, i) => ({ key: `${i}:${h}`, title: h, action: { icon: BookmarkPlus, label: "Save as a snippet", onPress: () => (saveSnippet(h), haptics.success(), toast("Saved as a snippet", "ok")) } }))}
          onClose={() => (setPicker(null), box.current?.focus())}
          onPick={(row) => {
            setText(row.title);
            setPicker(null);
            box.current?.focus();
          }}
        />
      )}
      {picker === "snippets" && (
        <PickSheet
          title="Snippets"
          searchable
          empty="Save prompts you use often: type one and save it here, or save one from the prompt history."
          rows={snippets.map((sn) => ({ key: sn, title: sn, action: { icon: Trash2, label: "Delete this snippet", danger: true, onPress: () => removeSnippet(sn) } }))}
          onClose={() => (setPicker(null), box.current?.focus())}
          onPick={(row) => {
            setText(text.trim() ? `${text.trimEnd()} ${row.title}` : row.title);
            setPicker(null);
            box.current?.focus();
          }}
          footer={
            text.trim() ? (
              <Tap className="chat-composer-pill wide" onPress={() => (saveSnippet(text), haptics.success(), toast("Saved as a snippet", "ok"))}>
                <BookmarkPlus size={15} color="var(--accent)" />
                <span>Save what I typed as a snippet</span>
              </Tap>
            ) : undefined
          }
        />
      )}
    </div>
  );
}
