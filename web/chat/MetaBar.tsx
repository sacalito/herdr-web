// Ported from herdr-app src/ui/chat/MetaBar.tsx at 5772389 (same exports: modelName, MetaBar), DOM version.
// The line over the chat: the agent's model, its effort, its permission mode and how full its context is. Click
// the model to switch it (/model), the effort to set it (/effort), the mode to pick one (shift+tab until Claude
// Code's own mode line shows it; Codex: one shift+tab), the ring to compact when the context is getting full.
// Styles: ./metabar.css.
import { ChevronDown, Gauge, Map as MapIcon, Shield, ShieldCheck, ShieldOff, Sparkles } from "lucide-react";
import { useState } from "react";
import type { ChatMeta, HerdrSession } from "../core/contract";
import { parseMode } from "../core/prompt";
import { setRunning } from "./commands";
import * as haptics from "./haptics";
import { Tap } from "./kit";
import { sheet, toast } from "./overlay";
import { PickSheet } from "./PickSheet";
import "./metabar.css";

const MODELS = [
  { name: "opus", title: "Opus", sub: "The most capable, for hard problems" },
  { name: "sonnet", title: "Sonnet", sub: "Fast and capable, for everyday work" },
  { name: "haiku", title: "Haiku", sub: "The quickest, for small tasks" },
  { name: "default", title: "Default", sub: "Whatever this agent is set up to use" },
];

const EFFORTS = [
  { name: "low", title: "Low", sub: "Quickest answers, least thinking" },
  { name: "medium", title: "Medium", sub: "Balanced" },
  { name: "high", title: "High", sub: "Thinks more on hard steps" },
  { name: "xhigh", title: "Extra high", sub: "Thinks a lot more" },
  { name: "max", title: "Max", sub: "As much as it takes" },
];
const effortTitle = (e: string) => EFFORTS.find((x) => x.name === e)?.title ?? e;

type Tone = "muted" | "accent" | "working" | "blocked";
const MODES: Record<string, { label: string; icon: typeof Shield; tone: Tone }> = {
  default: { label: "Asks first", icon: Shield, tone: "muted" },
  acceptEdits: { label: "Accepts edits", icon: ShieldCheck, tone: "accent" },
  plan: { label: "Plan mode", icon: MapIcon, tone: "working" },
  auto: { label: "Auto", icon: Sparkles, tone: "accent" },
  bypassPermissions: { label: "Bypasses permissions", icon: ShieldOff, tone: "blocked" },
};
const MODE_ROWS = [
  { key: "default", sub: "Asks before edits and commands" },
  { key: "acceptEdits", sub: "Edits files without asking, asks for commands" },
  { key: "plan", sub: "Reads and plans, changes nothing" },
  { key: "auto", sub: "Decides by itself what is safe to run" },
  { key: "bypassPermissions", sub: "Never asks (only if the session was started with it)" },
];
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Presses shift+tab until Claude Code's own mode line shows `target` (at most one full turn of the cycle). Never
 * while a question is open: there shift+tab answers it ("Yes, allow all edits during this session").
 */
async function switchMode(session: HerdrSession, address: string, target: string): Promise<boolean> {
  for (let i = 0; i <= 6; i++) {
    const screen = await session.read(address, 0);
    const now = parseMode(screen);
    if (now === null) throw new Error("answer the open question first");
    if (now === target) return true;
    if (i === 6) break;
    await session.keys(address, ["shift+tab"]);
    await wait(350);
  }
  return false;
}

/** "claude-opus-5-5" -> "Opus 5.5" */
export function modelName(model: string) {
  const m = /^claude-([a-z]+)-(\d+(?:-\d+)?)/.exec(model);
  if (!m) return model.replace(/^claude-/, "");
  return `${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]!.replace("-", ".")}`;
}

function Ring({ pct }: { pct: number }) {
  const r = 6.5;
  const c = 2 * Math.PI * r;
  return (
    <svg width={18} height={18} viewBox="0 0 18 18" aria-hidden>
      <circle cx={9} cy={9} r={r} stroke="var(--hover)" strokeWidth={2.6} fill="none" />
      <circle cx={9} cy={9} r={r} stroke="currentColor" strokeWidth={2.6} fill="none" strokeDasharray={`${(c * Math.min(100, Math.max(0, pct))) / 100} ${c}`} strokeLinecap="round" transform="rotate(-90 9 9)" />
    </svg>
  );
}

export function MetaBar({ meta, session, address, feedKey, working }: { meta: ChatMeta; session: HerdrSession; address: string; feedKey: string; working: boolean }) {
  const [picking, setPicking] = useState<null | "model" | "effort" | "mode">(null);
  // the transcript tells the mode only with the next message: the one just picked is shown until then
  const [picked, setPicked] = useState<{ from: string | undefined; mode: string } | null>(null);
  // the transcript moved on: what it says wins from now on
  if (picked && picked.from !== meta.mode) setPicked(null);
  const claude = !meta.model || meta.model.startsWith("claude");
  const modeKey = picked && picked.from === meta.mode ? picked.mode : meta.mode;
  const mode = modeKey ? MODES[modeKey] ?? { label: modeKey, icon: Shield, tone: "muted" as const } : null;
  const pct = meta.contextPct;
  const pctTone = pct === undefined ? "dim" : pct >= 85 ? "blocked" : pct >= 70 ? "working" : "muted";

  const run = (command: string) => {
    setRunning(address, `Running ${command.split(" ")[0]}…`, feedKey);
    session.send(address, command).catch((e) => toast(`${command}: ${e instanceof Error ? e.message : String(e)}`));
  };

  const context = () =>
    sheet({
      title: `Context ${pct}% full`,
      message: pct !== undefined && pct >= 70 ? "It is getting full. Compacting summarizes the conversation so far and frees most of it; the agent keeps the summary." : "Plenty of room left. Compacting summarizes the conversation so far and frees most of the context.",
      actions: [
        { label: "Compact now", hint: "/compact", disabled: working, onPress: () => run("/compact") },
        { label: "Start fresh", hint: "/clear", danger: true, disabled: working, onPress: () => run("/clear") },
      ],
    });

  return (
    <div className="chat-meta">
      <div className="chat-meta-row">
        {!!meta.model && (
          <Tap className="chat-meta-chip" onPress={() => setPicking("model")} label={`Model ${modelName(meta.model)}. Change`} title="Change the model (/model)">
            <span>{modelName(meta.model)}</span>
            <ChevronDown size={13} className="chat-meta-dim" />
          </Tap>
        )}
        {claude && !!meta.model && (
          <Tap className="chat-meta-chip" onPress={() => setPicking("effort")} label={`Effort ${meta.effort ? effortTitle(meta.effort) : "not known"}. Change`} title="Set the effort (/effort)">
            <Gauge size={13} className="chat-meta-dim" strokeWidth={2.2} />
            <span>{meta.effort ? effortTitle(meta.effort) : "Effort"}</span>
          </Tap>
        )}
        {mode && (
          <Tap
            className={`chat-meta-chip chat-tone-${mode.tone}`}
            label={`${mode.label}. Change the mode`}
            title="Change the permission mode (shift+tab)"
            onPress={() => {
              haptics.select();
              if (claude) setPicking("mode");
              else session.keys(address, ["shift+tab"]).catch((e) => toast(`Mode: ${e instanceof Error ? e.message : String(e)}`));
            }}
          >
            <mode.icon size={13} strokeWidth={2.2} />
            <span>{mode.label}</span>
          </Tap>
        )}
        <div className="chat-meta-fill" />
        {pct !== undefined && (
          <Tap className={`chat-meta-ring chat-tone-${pctTone}`} onPress={context} label={`Context ${pct} percent full`} title="Context used: compact or start fresh">
            <Ring pct={pct} />
            <span className="chat-meta-pct">{pct}%</span>
          </Tap>
        )}
      </div>
      {picking === "model" && (
        <PickSheet
          title="Model"
          tall={false}
          empty=""
          rows={MODELS.map((m) => ({ key: m.name, title: m.title, sub: m.sub, badge: meta.model?.includes(m.name) ? "Now" : undefined }))}
          onClose={() => setPicking(null)}
          onPick={(row) => {
            setPicking(null);
            haptics.bump();
            run(`/model ${row.key}`);
          }}
        />
      )}
      {picking === "mode" && (
        <PickSheet
          title="Mode"
          tall={false}
          empty=""
          rows={MODE_ROWS.map((m) => ({ key: m.key, title: MODES[m.key]!.label, sub: m.sub, badge: modeKey === m.key ? "Now" : undefined }))}
          onClose={() => setPicking(null)}
          onPick={(row) => {
            setPicking(null);
            haptics.bump();
            const from = meta.mode;
            switchMode(session, address, row.key).then(
              (ok) => {
                if (ok) setPicked({ from, mode: row.key });
                toast(ok ? `${MODES[row.key]!.label}` : `${MODES[row.key]!.label} is not available in this session`, ok ? "ok" : "error");
              },
              (e: unknown) => toast(`Mode: ${e instanceof Error ? e.message : String(e)}`),
            );
          }}
        />
      )}
      {picking === "effort" && (
        <PickSheet
          title="Effort"
          tall={false}
          empty=""
          rows={EFFORTS.map((e) => ({ key: e.name, title: e.title, sub: e.sub, badge: meta.effort === e.name ? "Now" : undefined }))}
          onClose={() => setPicking(null)}
          onPick={(row) => {
            setPicking(null);
            haptics.bump();
            run(`/effort ${row.key}`);
          }}
        />
      )}
    </div>
  );
}
