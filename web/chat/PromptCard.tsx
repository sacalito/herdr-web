// Ported from herdr-app src/ui/chat/PromptCard.tsx at 5772389 (same export and props), DOM version.
// What a blocked agent is waiting on: its question, WHAT it wants to do (the command, the diff, the plan),
// and one big button per choice. A press picks that option (feed.choose re-reads the screen first, so the
// keys are right). A question with several answers allowed: the options toggle, then Submit.
// Claude Code's sign-in screen: the link opens in a new tab (or is copied), the code is pasted back here.
// Desktop: number keys 1-9 pick an option and Esc cancels (Esc on the agent), while the chat has the
// keyboard (not a text field, no sheet or dialog open). Typing in the message box instead = "No, and tell it
// what to do instead" (the Composer sends it through the prompt).
import { Check, ChevronDown, CircleHelp, Copy, CornerDownLeft, ExternalLink, LogIn } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ChatFeed, ChatPrompt, HerdrSession } from "../core/contract";
import * as haptics from "./haptics";
import { Button, Tap } from "./kit";
import { overlayOpen, toast } from "./overlay";
import { pickSheetOpen } from "./PickSheet";
import { CodeBlock, Markdown } from "./Markdown";
import { ToolDiff, editsOf, patchOf } from "./Tools";
import "./promptcard.css";

const NO = /^(no\b|cancel|deny|reject)/i;

/** The chat this card is in: the element whose focus means "the keys are for this chat". */
const chatRootOf = (el: HTMLElement) => el.closest<HTMLElement>("[data-chat-drop], .chat-view") ?? el.parentElement;

const isTextField = (el: Element | null) => !!el && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el as HTMLElement).isContentEditable);

function visible(el: HTMLElement) {
  if (typeof el.checkVisibility === "function") return el.checkVisibility({ visibilityProperty: true } as CheckVisibilityOptions);
  return el.offsetParent !== null && getComputedStyle(el).visibility !== "hidden";
}

/** Do the number keys / Esc go to this card right now? */
function ownsKeys(card: HTMLElement): boolean {
  if (overlayOpen() || pickSheetOpen() || !visible(card)) return false;
  const a = document.activeElement;
  if (isTextField(a)) return false;
  if (a && a !== document.body) {
    const root = chatRootOf(card);
    return !!root && root.contains(a);
  }
  // nothing focused: the first prompt card on screen
  return [...document.querySelectorAll<HTMLElement>(".chat-prompt-card")].find(visible) === card;
}

/** Claude Code's sign-in screen: open the link here, sign in, paste the code it shows back into the agent. */
function SignIn({ login, feed }: { login: NonNullable<ChatPrompt["login"]>; feed: ChatFeed }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const open = () => {
    haptics.bump();
    const w = window.open(login.url, "_blank", "noopener");
    if (!w) toast("Open: the browser blocked the new tab. Copy the link instead.");
  };
  const copy = () => navigator.clipboard.writeText(login.url).then(() => toast("Link copied", "ok"), () => toast("Copy: the browser refused the clipboard"));
  const send = async () => {
    const c = code.trim();
    if (!c || busy) return;
    haptics.bump();
    setBusy(true);
    try {
      // pasted + Enter, as typed at "Paste code here if prompted"
      await feed.choose(null, c);
      setCode("");
    } catch (e) {
      toast(`Sign in: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="chat-prompt-signin">
      <div className="chat-prompt-note">{login.code ? "Open the sign-in page, approve, then paste the code it shows here." : "Open the sign-in page and approve: the agent goes on by itself."}</div>
      <div className="chat-prompt-coderow">
        <Button label="Open the sign-in page" icon={ExternalLink} onPress={open} style={{ flex: 1 }} />
        <Button label="Copy link" icon={Copy} kind="ghost" onPress={copy} />
      </div>
      <div className="chat-prompt-url" title={login.url}>{login.url}</div>
      {login.code && (
        <div className="chat-prompt-coderow">
          <input
            className="chat-prompt-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void send();
              }
            }}
            placeholder="Paste the code"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            aria-label="Sign-in code"
          />
          <Button label="Send" icon={LogIn} kind="accent" busy={busy} disabled={!code.trim()} onPress={() => void send()} />
        </div>
      )}
    </div>
  );
}

/** What the agent is asking to do, drawn from the pending tool call. */
function What({ prompt }: { prompt: ChatPrompt }) {
  const tool = prompt.tool;
  if (!tool) return null;
  const input = tool.input as Record<string, unknown> | null;
  const text = (k: string) => (input && typeof input[k] === "string" ? (input[k] as string) : "");
  let body = null;
  if (tool.name === "Bash" && text("command"))
    body = (
      <>
        {!!text("description") && <div className="chat-prompt-what-note">{text("description")}</div>}
        <CodeBlock flat code={text("command")} lang="bash" title="command" maxHeight={150} />
      </>
    );
  else if (editsOf(tool).length || patchOf(tool))
    body = (
      <div className="chat-prompt-scroll" style={{ maxHeight: 260 }}>
        <ToolDiff tool={tool} max={120} />
      </div>
    );
  else if (text("plan"))
    body = (
      <div className="chat-prompt-scroll chat-prompt-plan" style={{ maxHeight: 320 }}>
        <Markdown text={text("plan")} />
      </div>
    );
  else if (text("url") || text("query") || text("pattern") || text("file_path")) body = <CodeBlock flat code={text("url") || text("query") || text("pattern") || text("file_path")} title={tool.name} />;
  if (!body) return null;
  return <div className="chat-prompt-what">{body}</div>;
}

/** The key shown on an option: its own single key ("y", "1"), else its number. */
const keyLabel = (o: ChatPrompt["options"][number], i: number) => (o.keys.length === 1 && o.keys[0]!.length === 1 ? o.keys[0]! : String(i + 1));

export function PromptCard({ prompt, feed, session, address }: { prompt: ChatPrompt; feed: ChatFeed; session: HerdrSession; address: string }) {
  const [sent, setSent] = useState<number | null>(null);
  // folded = one line, so the conversation above can be read before answering
  const [folded, setFolded] = useState(false);
  const [checked, setChecked] = useState<Set<number>>(new Set());
  const card = useRef<HTMLDivElement>(null);
  const [question, ...rest] = prompt.question.split("\n");
  // the question's own extra lines repeat the command when the tool is shown: the tool view wins
  const detail = prompt.tool ? "" : rest.join("\n").trim();
  const multi = !!prompt.multiSelect;
  const firstYes = prompt.options.findIndex((o) => !NO.test(o.label));

  const fail = (e: unknown) => toast(`Answer: ${e instanceof Error ? e.message : String(e)}`);

  const pick = async (i: number) => {
    haptics.bump();
    if (multi) {
      // toggles on the agent's own menu too, so what is checked here is what gets submitted
      setChecked((old) => {
        const next = new Set(old);
        if (!next.delete(i)) next.add(i);
        return next;
      });
      return feed.choose(i).catch(fail);
    }
    setSent(i);
    try {
      await feed.choose(i);
    } catch (e) {
      fail(e);
    } finally {
      setTimeout(() => setSent(null), 1200);
    }
  };

  const submit = async () => {
    haptics.bump();
    setSent(-1);
    try {
      await session.keys(address, prompt.submitKeys ?? ["enter"]);
    } catch (e) {
      fail(e);
    } finally {
      setTimeout(() => setSent(null), 1200);
    }
  };

  const cancel = () => {
    haptics.warn();
    session.keys(address, ["esc"]).catch(fail);
  };

  /** "Or tell it what to do instead": the message box of this chat gets the keyboard. */
  const focusBox = () => {
    const root = card.current && chatRootOf(card.current);
    const box = root?.querySelector<HTMLTextAreaElement>(".chat-composer-input") ?? document.querySelector<HTMLTextAreaElement>(".chat-composer-input");
    box?.focus();
  };

  // number keys 1-9 pick, Esc cancels, while this chat has the keyboard
  const keys = useRef({ pick, cancel, sent, prompt });
  keys.current = { pick, cancel, sent, prompt };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || !card.current || !ownsKeys(card.current)) return;
      const k = keys.current;
      if (e.key === "Escape") {
        e.preventDefault();
        k.cancel();
        return;
      }
      if (!/^[1-9]$/.test(e.key) || k.sent !== null) return;
      const i = k.prompt.options.findIndex((o, n) => keyLabel(o, n) === e.key);
      const at = i >= 0 ? i : Number(e.key) - 1;
      if (at >= k.prompt.options.length) return;
      e.preventDefault();
      void k.pick(at);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="chat-prompt-card" ref={card}>
      <Tap className="chat-prompt-head" onPress={() => setFolded((f) => !f)} scale={0.995} label={folded ? "Show the choices" : "Hide the choices"}>
        <CircleHelp size={15} color="var(--blocked)" strokeWidth={2.2} />
        <span className="chat-prompt-needs">Needs you</span>
        {folded && <span className="chat-prompt-folded">{question}</span>}
        <span style={{ flex: folded ? 0 : 1 }} />
        <ChevronDown size={18} color="var(--dim)" className={`chat-prompt-chev${folded ? " up" : ""}`} />
      </Tap>
      {!folded && (
        <>
          <div className="chat-prompt-question">{question}</div>
          <What prompt={prompt} />
          {prompt.login && <SignIn login={prompt.login} feed={feed} />}
          {!!detail && (
            <div className="chat-prompt-detail">
              <pre>{detail}</pre>
            </div>
          )}
          <div className="chat-prompt-options">
            {prompt.options.map((o, i) => {
              const on = multi && checked.has(i);
              const no = NO.test(o.label);
              // the big button: the first option that is not a no ("No, exit" can come first, as in the folder trust)
              const primary = !multi && !prompt.login && i === firstYes;
              const cls = `chat-prompt-option${primary ? " primary" : ""}${on ? " on" : ""}${no ? " no" : ""}${sent !== null && sent !== i ? " faded" : ""}`;
              return (
                <Tap key={i} className={cls} disabled={sent !== null} onPress={() => void pick(i)} label={o.label} title={`Key ${keyLabel(o, i)}`}>
                  {multi ? (
                    <span className={`chat-prompt-check${on ? " on" : ""}`}>{on && <Check size={14} strokeWidth={3.2} />}</span>
                  ) : (
                    <span className="chat-prompt-key">{keyLabel(o, i)}</span>
                  )}
                  <span className="chat-prompt-option-texts">
                    <span className="chat-prompt-option-label">{o.label}</span>
                    {!!o.description && <span className="chat-prompt-option-note">{o.description}</span>}
                  </span>
                </Tap>
              );
            })}
            {multi && (
              <Tap className="chat-prompt-option primary submit" disabled={sent !== null || checked.size === 0} onPress={() => void submit()} label="Submit the answers">
                <span className="chat-prompt-option-label">{checked.size ? `Submit ${checked.size} ${checked.size === 1 ? "answer" : "answers"}` : "Pick one or more"}</span>
              </Tap>
            )}
          </div>
          {!prompt.login && (
            <div className="chat-prompt-foot">
              <button type="button" className="chat-prompt-instead" onClick={focusBox}>
                <CornerDownLeft size={13} />
                Or tell it what to do instead
              </button>
              <span className="chat-prompt-keys">
                <kbd>1</kbd>-<kbd>{Math.min(9, prompt.options.length)}</kbd> pick · <kbd>Esc</kbd> cancel
              </span>
            </div>
          )}
        </>
      )}
    </div>
  );
}
