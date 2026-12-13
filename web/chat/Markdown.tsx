// Ported from herdr-app src/ui/chat/Markdown.tsx at 5772389 (same exports: CodeBlock, Markdown), DOM version.
// Markdown for assistant messages: headings, lists, quotes, tables, links, inline code, and code blocks in
// JetBrains Mono with a Copy button. Parsing is marked's lexer; drawing is ours (no innerHTML), so it looks like
// the app's. Desktop: code blocks and tables scroll sideways, text is selectable (right-click = message actions).
// Styles: ./markdown.css.
import { Check, Copy } from "lucide-react";
import { lexer, type Token, type Tokens } from "marked";
import { memo, useMemo, useState, type ReactNode } from "react";
import * as haptics from "./haptics";
import { highlight } from "./highlight";
import { toast } from "./overlay";
import { C } from "./theme";
import "./markdown.css";

/** A code block: language, Copy, horizontal scroll, light highlighting. Also used by tool results. */
export const CodeBlock = memo(function CodeBlock({ code, lang = "", title, maxHeight, flat }: { code: string; lang?: string; title?: string; maxHeight?: number; flat?: boolean }) {
  const [copied, setCopied] = useState(false);
  // colors are CSS variable refs: a theme change needs no new spans
  const spans = useMemo(() => highlight(code, lang, C), [code, lang]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      toast("Could not copy");
      return;
    }
    haptics.success();
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className={`chat-code${flat ? " flat" : ""}`}>
      <div className="chat-code-head">
        <span className="chat-code-lang">{title ?? (lang || "code")}</span>
        <button type="button" className={`chat-code-copy${copied ? " copied" : ""}`} onClick={(e) => (e.stopPropagation(), void copy())} aria-label="Copy code">
          {copied ? <Check size={14} /> : <Copy size={14} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="chat-code-body" style={maxHeight ? { maxHeight } : undefined}>
        <code>
          {spans.map((sp, i) => (
            <span key={i} style={sp.italic ? { color: sp.color, fontStyle: "italic" } : { color: sp.color }}>{sp.text}</span>
          ))}
        </code>
      </pre>
    </div>
  );
});

const safeHref = (href: string) => (/^(https?:|mailto:)/i.test(href) ? href : null);

function inline(tokens: Token[] | undefined, key = "i"): ReactNode[] {
  if (!tokens) return [];
  return tokens.map((tok, i) => {
    const k = `${key}${i}`;
    switch (tok.type) {
      case "strong":
        return <strong key={k}>{inline((tok as Tokens.Strong).tokens, k)}</strong>;
      case "em":
        return <em key={k}>{inline((tok as Tokens.Em).tokens, k)}</em>;
      case "del":
        return <del key={k}>{inline((tok as Tokens.Del).tokens, k)}</del>;
      case "codespan":
        return <code key={k} className="chat-md-code">{unescape((tok as Tokens.Codespan).text)}</code>;
      case "br":
        return <br key={k} />;
      case "link": {
        const link = tok as Tokens.Link;
        const href = safeHref(link.href);
        if (!href) return <span key={k} className="chat-md-link">{inline(link.tokens, k)}</span>;
        return (
          <a key={k} className="chat-md-link" href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
            {inline(link.tokens, k)}
          </a>
        );
      }
      case "image":
        return <span key={k} className="chat-md-link">{(tok as Tokens.Image).text || "image"}</span>;
      case "text": {
        const tx = tok as Tokens.Text;
        return tx.tokens?.length ? <span key={k}>{inline(tx.tokens, k)}</span> : unescape(tx.text);
      }
      case "escape":
        return (tok as Tokens.Escape).text;
      default:
        return "raw" in tok ? tok.raw : "";
    }
  });
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };
const unescape = (text: string) => text.replace(/&(amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m] ?? m);

function blocks(tokens: Token[], key: string): ReactNode[] {
  const out: ReactNode[] = [];
  tokens.forEach((tok, i) => {
    const k = `${key}${i}`;
    let node: ReactNode = null;
    switch (tok.type) {
      case "space":
        return;
      case "heading": {
        const h = tok as Tokens.Heading;
        const Tag = h.depth <= 1 ? "h1" : h.depth === 2 ? "h2" : "h3";
        node = <Tag key={k} className="chat-md-h">{inline(h.tokens, k)}</Tag>;
        break;
      }
      case "paragraph":
        node = <p key={k} className="chat-md-p">{inline((tok as Tokens.Paragraph).tokens, k)}</p>;
        break;
      case "text": {
        const tx = tok as Tokens.Text;
        node = <p key={k} className="chat-md-p">{tx.tokens ? inline(tx.tokens, k) : unescape(tx.text)}</p>;
        break;
      }
      case "code": {
        const c = tok as Tokens.Code;
        node = <div key={k} className="chat-md-block"><CodeBlock code={c.text} lang={(c.lang ?? "").split(/\s/)[0]} /></div>;
        break;
      }
      case "blockquote":
        node = <blockquote key={k} className="chat-md-quote">{blocks((tok as Tokens.Blockquote).tokens, k)}</blockquote>;
        break;
      case "hr":
        node = <hr key={k} className="chat-md-hr" />;
        break;
      case "list": {
        const list = tok as Tokens.List;
        const start = typeof list.start === "number" ? list.start : 1;
        node = (
          <div key={k} className="chat-md-list">
            {list.items.map((item, n) => (
              <div key={n} className="chat-md-li">
                {item.task ? (
                  <span className={`chat-md-check${item.checked ? " on" : ""}`}>{item.checked && <Check size={11} color="#fff" strokeWidth={3} />}</span>
                ) : list.ordered ? (
                  <span className="chat-md-num">{start + n}.</span>
                ) : (
                  <span className="chat-md-bullet">•</span>
                )}
                <div className="chat-md-li-body">{blocks(item.tokens, `${k}-${n}-`)}</div>
              </div>
            ))}
          </div>
        );
        break;
      }
      case "table": {
        const tb = tok as Tokens.Table;
        node = (
          <div key={k} className="chat-md-table-wrap">
            <table className="chat-md-table">
              <thead>
                <tr>
                  {tb.header.map((h, n) => (
                    <th key={n} style={h.align ? { textAlign: h.align } : undefined}>{inline(h.tokens, `${k}h${n}`)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {tb.rows.map((row, r) => (
                  <tr key={r}>
                    {row.map((cell, n) => (
                      <td key={n} style={cell.align ? { textAlign: cell.align } : undefined}>{inline(cell.tokens, `${k}r${r}c${n}`)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
        break;
      }
      case "html":
        node = <p key={k} className="chat-md-p">{(tok as Tokens.HTML).text.trim()}</p>;
        break;
      default:
        node = "raw" in tok && tok.raw.trim() ? <p key={k} className="chat-md-p">{tok.raw}</p> : null;
    }
    if (node) out.push(node);
  });
  return out;
}

// Parsed markdown is kept (by its text), so a message re-rendered because a neighbour changed is not parsed
// again. A streaming message changes its text every tick: only the latest few hundred are kept.
const lexed = new Map<string, Token[] | null>();
function lex(text: string): Token[] | null {
  const hit = lexed.get(text);
  if (hit !== undefined) return hit;
  let tokens: Token[] | null;
  try {
    tokens = lexer(text, { gfm: true, breaks: true });
  } catch {
    tokens = null;
  }
  if (lexed.size > 400) for (const k of [...lexed.keys()].slice(0, 100)) lexed.delete(k);
  lexed.set(text, tokens);
  return tokens;
}

export const Markdown = memo(function Markdown({ text, dim, selectable = true }: { text: string; dim?: boolean; /** let the text be selected (desktop: on; phones: CSS turns it off, a long press opens the message actions) */ selectable?: boolean }) {
  const tokens = useMemo(() => lex(text), [text]);
  const cls = `chat-md${dim ? " dim" : ""}${selectable ? "" : " noselect"}`;
  if (!tokens) return <div className={cls}><p className="chat-md-p">{text}</p></div>;
  return <div className={cls}>{blocks(tokens, "b")}</div>;
});
