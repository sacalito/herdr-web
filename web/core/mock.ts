// Copied verbatim from herdr-app src/core/mock.ts at the 2026-12-22 send-now change (herdr-web: minimal edits marked `// herdr-web:`).
// A fake HerdrSession with demo data: what "Try the demo" opens (and what app reviewers see).
// Nothing here talks to a network. Names are made up (server-1, laptop, api, web...).
// It behaves: agents stream, a blocked agent waits on a choice, send/interrupt/keys answer,
// layout commands change the world, the files are a small in-memory tree.

import type {
  Agent,
  ChatActivity,
  ChatBlock,
  ChatFeed,
  ChatMessage,
  ChatMeta,
  ChatPrompt,
  FileEntry,
  HerdrSession,
  LayoutCommand,
  LayoutNode,
  Machine,
  MachineLoad,
  Pane,
  PastSession,
  Program,
  SearchHit,
  SessionSnapshot,
  SessionState,
  SlashCommand,
  Space,
  Status,
  Tab,
  TodoItem,
  TermStream,
  World,
} from "./contract";
import { demoAttach } from "../terminal/demo-stream";
import { mergeHits, searchMessages } from "./extras";

const CLAUDE: Program = { key: "claude", name: "Claude Code", icon: "claude.svg", agent: true };
const CODEX: Program = { key: "codex", name: "Codex", icon: "codex.svg", agent: true };
const GEMINI: Program = { key: "gemini", name: "Gemini", icon: "gemini.svg", agent: true };
const SHELL: Program = { key: "zsh", name: "zsh", icon: "shell.svg", tint: true };
const NODE: Program = { key: "node", name: "node", icon: "node.svg" };
const NEXT: Program = { key: "next", name: "next", icon: "next.svg", tint: true };
const PYTHON: Program = { key: "python", name: "python", icon: "python.svg" };
const NVIM: Program = { key: "nvim", name: "nvim", icon: "nvim.svg" };

const MIN = 60_000;
const enc = new TextEncoder();
let seq = 0;
const uid = (p: string) => `${p}${(++seq).toString(36)}`;

// ---------------------------------------------------------------------------------------------
// Chat

class MockFeed implements ChatFeed {
  messages: ChatMessage[] = [];
  available = true;
  prompt: ChatPrompt | null = null;
  /** what a working agent's screen says right now (the session fakes it for the demo) */
  activity: ChatActivity | null = null;
  /** true until the first read finished: here, a moment after the first subscriber */
  loading = true;
  meta: ChatMeta | null = null;
  todos: TodoItem[] | null = null;
  partial: string | null = null;
  readError: string | null = null;
  get freshAt() {
    return this.loading ? 0 : Date.now();
  }
  /** the session answers a choice (it knows the agent) */
  onChoose: (index: number | null, text?: string) => Promise<void> = async () => {};
  choose(index: number | null, text?: string) {
    return this.onChoose(index, text);
  }
  set(patch: Partial<Pick<MockFeed, "meta" | "todos" | "partial" | "readError">>) {
    Object.assign(this, patch);
    for (const cb of this.subs) cb();
  }
  private subs = new Set<() => void>();
  private earlier: ChatMessage[][] = [];

  constructor(messages: ChatMessage[], opts: { available?: boolean; prompt?: ChatPrompt | null; earlier?: ChatMessage[][] } = {}) {
    this.messages = messages;
    this.available = opts.available ?? true;
    this.prompt = opts.prompt ?? null;
    this.earlier = opts.earlier ?? [];
  }

  subscribe(cb: () => void) {
    this.subs.add(cb);
    if (this.loading && !this.loadTimer)
      this.loadTimer = setTimeout(() => {
        this.loading = false;
        for (const fn of this.subs) fn();
      }, 450);
    return () => void this.subs.delete(cb);
  }
  private loadTimer: ReturnType<typeof setTimeout> | null = null;

  emit() {
    this.messages = [...this.messages];
    for (const cb of this.subs) cb();
  }

  push(m: ChatMessage) {
    this.messages.push(m);
    this.emit();
  }

  /** replaces the last message's blocks (streaming) */
  patchLast(blocks: ChatBlock[]) {
    const last = this.messages[this.messages.length - 1];
    if (!last) return;
    this.messages[this.messages.length - 1] = { ...last, blocks };
    this.emit();
  }

  setActivity(a: ChatActivity | null) {
    this.activity = a;
    for (const cb of this.subs) cb();
  }

  setPrompt(p: ChatPrompt | null) {
    this.prompt = p;
    this.emit();
  }

  async loadEarlier() {
    await wait(650);
    const page = this.earlier.shift();
    if (!page) return false;
    this.messages = [...page, ...this.messages];
    for (const cb of this.subs) cb();
    return this.earlier.length > 0;
  }

  /** a view on screen (nothing to read faster here) */
  watch(_on: boolean) {}

  close() {}
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const user = (time: number, text: string, extra: ChatBlock[] = []): ChatMessage => ({ id: uid("m"), role: "user", time, blocks: [...extra, { kind: "text", text }] });
const assistant = (time: number, blocks: ChatBlock[]): ChatMessage => ({ id: uid("m"), role: "assistant", time, blocks });
const text = (t: string): ChatBlock => ({ kind: "text", text: t });
const thinking = (t: string): ChatBlock => ({ kind: "thinking", text: t });
const tool = (name: string, summary: string, input: unknown, result?: string, isError = false): ChatBlock => ({
  kind: "tool",
  id: uid("tu"),
  name,
  summary,
  input,
  result: result === undefined ? undefined : { text: result, isError },
});

const RATE_LIMIT_TS = `import type { Request, Response, NextFunction } from "express";
import { redis } from "../lib/redis";

type Options = { windowMs: number; max: number };

export function rateLimit({ windowMs, max }: Options) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const key = \`rl:\${req.ip}:\${Math.floor(Date.now() / windowMs)}\`;
    const hits = await redis.incr(key);
    if (hits === 1) await redis.pexpire(key, windowMs);

    res.setHeader("X-RateLimit-Limit", max);
    res.setHeader("X-RateLimit-Remaining", Math.max(0, max - hits));
    if (hits > max) return res.status(429).json({ error: "Too many requests" });
    next();
  };
}`;

function apiTranscript(now: number): { messages: ChatMessage[]; earlier: ChatMessage[][]; prompt: ChatPrompt } {
  const t = now - 9 * MIN;
  const earlier: ChatMessage[][] = [
    [
      user(t - 50 * MIN, "What does the health endpoint return when the database is down?"),
      assistant(t - 49 * MIN, [
        tool("Read", "src/routes/health.ts", { file_path: "/home/dev/api/src/routes/health.ts" }, 'router.get("/health", async (_req, res) => {\n  const db = await ping();\n  res.status(db ? 200 : 503).json({ ok: db });\n});'),
        text("It answers **503** with `{ \"ok\": false }`. The check is a single `ping()` against the pool, so a slow database also counts as down after the 2 s timeout."),
      ]),
      user(t - 40 * MIN, "Good. Add the build SHA to that response."),
      assistant(t - 39 * MIN, [
        tool("Edit", "src/routes/health.ts", { file_path: "/home/dev/api/src/routes/health.ts", old_string: "res.status(db ? 200 : 503).json({ ok: db });", new_string: "res.status(db ? 200 : 503).json({ ok: db, sha: process.env.BUILD_SHA ?? \"dev\" });" }, "The file was updated."),
        text("Done. `/health` now returns `sha` next to `ok`; it falls back to `dev` outside CI."),
      ]),
    ],
    [
      user(t - 95 * MIN, "Set up the project: install and run the tests once so we know where we stand."),
      assistant(t - 94 * MIN, [
        tool("Bash", "npm ci && npm test", { command: "npm ci && npm test", description: "Install and run the tests" }, "added 412 packages in 9s\n\n Test Files  18 passed (18)\n      Tests  126 passed (126)\n   Duration  4.31s"),
        text("Clean install, **126 tests passing** across 18 files. Nothing is flaky on a second run."),
      ]),
    ],
  ];

  const pending = tool("Bash", "npm run migrate -- --name add_rate_limit_overrides", {
    command: "npm run migrate -- --name add_rate_limit_overrides",
    description: "Create the migration for per-key overrides",
  });

  const messages: ChatMessage[] = [
    user(t, "Add rate limiting to the public API. 100 requests a minute per IP, and API keys should be able to have their own limit.", [
      { kind: "image", mediaType: "image/png", base64: DEMO_PNG },
    ]),
    assistant(t + 20_000, [
      thinking(
        "The user wants a per-IP limit with per-key overrides. Let me look at how middleware is registered and whether Redis is already a dependency.\n\nIf Redis is there, a fixed window counter with INCR + PEXPIRE is the simplest thing that works across the two instances. A sliding window would be smoother but needs a sorted set per client; not worth it for 100/min.",
      ),
      text("I'll look at how requests reach the routes first, then add the limiter as middleware."),
      tool("Grep", "app.use(  in src/", { pattern: "app\\.use\\(", path: "src/" }, "src/app.ts:14:app.use(helmet());\nsrc/app.ts:15:app.use(express.json({ limit: \"1mb\" }));\nsrc/app.ts:16:app.use(requestId());\nsrc/app.ts:22:app.use(\"/v1\", authenticate, v1);"),
      tool("Read", "src/app.ts", { file_path: "/home/dev/api/src/app.ts" }, 'import express from "express";\nimport helmet from "helmet";\nimport { authenticate } from "./middleware/auth";\nimport { requestId } from "./middleware/request-id";\nimport { v1 } from "./routes/v1";\n\nexport const app = express();\n\napp.use(helmet());\napp.use(express.json({ limit: "1mb" }));\napp.use(requestId());\n\napp.use("/v1", authenticate, v1);'),
      tool("Read", "src/lib/redis.ts", { file_path: "/home/dev/api/src/lib/redis.ts" }, 'import Redis from "ioredis";\n\nexport const redis = new Redis(process.env.REDIS_URL!);'),
    ]),
    assistant(t + 70_000, [
      text(
        "Redis is already here, so the limiter can be shared by both instances. The plan:\n\n1. A `rateLimit()` middleware with a fixed one-minute window\n2. Mount it on `/v1`, after `authenticate`, so it can see the API key\n3. A `rate_limit` column on `api_keys` for the overrides\n\nHere is the middleware:",
      ),
      tool("Write", "src/middleware/rate-limit.ts", { file_path: "/home/dev/api/src/middleware/rate-limit.ts", content: RATE_LIMIT_TS }, "File created successfully."),
      tool(
        "Edit",
        "src/app.ts",
        {
          file_path: "/home/dev/api/src/app.ts",
          old_string: 'app.use("/v1", authenticate, v1);',
          new_string: 'app.use("/v1", authenticate, rateLimit({ windowMs: 60_000, max: 100 }), v1);',
        },
        "The file was updated.",
      ),
      tool("Bash", "npm test -- rate-limit", { command: "npm test -- rate-limit", description: "Run the new tests" }, " FAIL  src/middleware/rate-limit.test.ts > rateLimit > uses the key's own limit\nAssertionError: expected 429 to be 200\n\n Test Files  1 failed (1)\n      Tests  1 failed | 4 passed (5)", true),
    ]),
    assistant(t + 150_000, [
      text(
        "Four of five pass. The failing one is the per-key override: the middleware never reads the key's own limit. The fix is small:\n\n```ts\nconst limit = req.apiKey?.rateLimit ?? max;\nif (hits > limit) return res.status(429).json({ error: \"Too many requests\" });\n```\n\n| Client | Limit | Window |\n|---|---|---|\n| Anonymous IP | 100 | 1 min |\n| API key (default) | 100 | 1 min |\n| API key with override | its own | 1 min |\n\n> The headers `X-RateLimit-Limit` and `X-RateLimit-Remaining` follow the limit that applied.\n\nThe override needs a new column, so I have to create a migration.",
      ),
      pending,
    ]),
  ];

  return {
    messages,
    earlier,
    prompt: {
      question: "Do you want to run this command?\n\nnpm run migrate -- --name add_rate_limit_overrides",
      options: [
        { label: "Yes", keys: ["1"] },
        { label: "Yes, and don't ask again for npm run migrate", keys: ["2"] },
        { label: "No, tell Claude what to do differently", keys: ["3"] },
      ],
      tool: pending as Extract<ChatBlock, { kind: "tool" }>,
      tellInsteadKeys: ["3"],
    },
  };
}

function webTranscript(now: number): ChatMessage[] {
  const t = now - 6 * MIN;
  return [
    user(t, "The checkout form is one 600-line component. Split it up, keep the behavior exactly the same."),
    assistant(t + 15_000, [
      thinking("Read the component first, find the seams: address, payment, summary. Keep state in the parent and pass handlers down so nothing changes for the tests."),
      tool("Read", "components/CheckoutForm.tsx", { file_path: "/home/dev/web/components/CheckoutForm.tsx" }, "// 612 lines"),
      text("There are three clear parts in there: **address**, **payment** and the **order summary**. I'll move each to its own file and leave the state where it is."),
      tool("TodoWrite", "4 tasks", { todos: [
        { content: "Extract AddressFields", status: "completed" },
        { content: "Extract PaymentFields", status: "completed" },
        { content: "Extract OrderSummary", status: "in_progress" },
        { content: "Run the checkout tests", status: "pending" },
      ] }, "Todos have been modified successfully."),
      { ...(tool("Task", "Find every test that renders CheckoutForm", { description: "Find every test that renders CheckoutForm", subagent_type: "Explore" }, "6 test files render CheckoutForm; none reach into its internals.") as Extract<ChatBlock, { kind: "tool" }>), subagent: { messages: 14, lastTool: "Grep", done: true } },
      tool("Write", "components/checkout/AddressFields.tsx", { file_path: "/home/dev/web/components/checkout/AddressFields.tsx", content: "export function AddressFields({ value, onChange }: Props) {\n  // ...\n}" }, "File created successfully."),
      tool("Write", "components/checkout/PaymentFields.tsx", { file_path: "/home/dev/web/components/checkout/PaymentFields.tsx", content: "export function PaymentFields({ value, onChange }: Props) {\n  // ...\n}" }, "File created successfully."),
    ]),
  ];
}

const WEB_STREAM: ((ChatBlock & { kind: "text" | "tool" }) | { pause: number })[] = [
  { kind: "text", text: "Address and payment are out. Now the order summary: it reads the cart from context, so it moves without any new props." },
  tool("Write", "components/checkout/OrderSummary.tsx", { file_path: "/home/dev/web/components/checkout/OrderSummary.tsx", content: "export function OrderSummary() {\n  const { items, total } = useCart();\n  // ...\n}" }, "File created successfully.") as ChatBlock & { kind: "tool" },
  tool("Edit", "components/CheckoutForm.tsx", { file_path: "/home/dev/web/components/CheckoutForm.tsx", old_string: "{/* summary */}\n<aside className=\"summary\">", new_string: "<OrderSummary />" }, "The file was updated.") as ChatBlock & { kind: "tool" },
  tool("Bash", "npm test -- checkout", { command: "npm test -- checkout", description: "Run the checkout tests" }, " Test Files  6 passed (6)\n      Tests  41 passed (41)\n   Duration  2.87s") as ChatBlock & { kind: "tool" },
  { kind: "text", text: "All **41 checkout tests pass**. `CheckoutForm.tsx` went from 612 lines to 148:\n\n- `checkout/AddressFields.tsx`\n- `checkout/PaymentFields.tsx`\n- `checkout/OrderSummary.tsx`\n\nNo behavior changed: the same state, the same handlers, the same markup." },
];

function infraTranscript(now: number): ChatMessage[] {
  const t = now - 34 * MIN;
  return [
    user(t, "The nightly backup ran twice last night. Find out why and fix the cron."),
    assistant(t + 30_000, [
      tool("Bash", "crontab -l", { command: "crontab -l" }, "0 3 * * * /opt/backup/run.sh\n0 3 * * * /opt/backup/run.sh >> /var/log/backup.log 2>&1"),
      text("The job is listed twice: an old line without logging and the newer one. I removed the first and kept the logged one."),
      tool("Bash", "crontab -l | sed '1d' | crontab -", { command: "crontab -l | sed '1d' | crontab -" }, ""),
      text("Fixed. One line left:\n\n```\n0 3 * * * /opt/backup/run.sh >> /var/log/backup.log 2>&1\n```\n\nTonight's run will be the first to check."),
    ]),
  ];
}

function mobileTranscript(now: number): ChatMessage[] {
  const t = now - 3 * MIN;
  return [
    user(t, "The app crashes when a push notification arrives while it is closed. Here is the log."),
    assistant(t + 12_000, [
      thinking("A crash on cold start from a notification usually means the handler touches something that is not ready yet."),
      tool("Grep", "addNotificationResponseReceivedListener", { pattern: "addNotificationResponseReceivedListener", path: "src/" }, "src/push/listener.ts:9:  Notifications.addNotificationResponseReceivedListener((r) => {"),
      tool("Read", "src/push/listener.ts", { file_path: "/Users/dev/mobile-app/src/push/listener.ts" }, "export function listen() {\n  Notifications.addNotificationResponseReceivedListener((r) => {\n    router.push(r.notification.request.content.data.url);\n  });\n}"),
      text("Found it. The listener calls `router.push` before the navigator has mounted. I'm moving the navigation behind the root layout's ready state."),
    ]),
  ];
}

function docsTranscript(now: number): ChatMessage[] {
  const t = now - 3 * 60 * MIN;
  return [
    user(t, "Proofread the getting started page."),
    assistant(t + 40_000, [
      tool("Read", "docs/getting-started.md", { file_path: "/Users/dev/docs/docs/getting-started.md" }, "# Getting started\n..."),
      text("Three fixes, all small:\n\n- *\"recieve\"* → **receive** (twice)\n- The install command was missing `--save-dev`\n- The last link pointed to a page that moved\n\nNothing else needs changing."),
    ]),
  ];
}

const PARTIAL =
  "The listener is fixed, so now I'm checking the cold start path: the root layout mounts the navigator after the fonts load, which is why the URL has to wait. I'll add a small test that opens the app from a notification and checks the route it lands on.";

const REPLY_STREAM =
  "On it. I checked the code around that and here is what I found:\n\n- The change is small and local\n- The existing tests cover it\n\n```ts\nexport const ok = true;\n```\n\nThat is done. Tell me if you want it taken further.";

// ---------------------------------------------------------------------------------------------
// Files: a small tree per machine

type FsNode = { dir: true; children: Record<string, FsNode>; mtime: number } | { dir: false; bytes: Uint8Array; mtime: number };

const file = (content: string | Uint8Array, mtime: number): FsNode => ({ dir: false, bytes: typeof content === "string" ? enc.encode(content) : content, mtime });
const folder = (children: Record<string, FsNode>, mtime: number): FsNode => ({ dir: true, children, mtime });

function demoTree(now: number, home: string): FsNode {
  const h = 3600_000;
  const project = (name: string) =>
    folder(
      {
        ".gitignore": file("node_modules/\ndist/\n.env\n", now - 90 * 24 * h),
        "README.md": file(`# ${name}\n\nThe ${name} service.\n\n## Run\n\n\`\`\`bash\nnpm ci\nnpm run dev\n\`\`\`\n\n## Test\n\n\`\`\`bash\nnpm test\n\`\`\`\n`, now - 5 * 24 * h),
        "package.json": file(JSON.stringify({ name, version: "1.4.0", private: true, scripts: { dev: "tsx watch src/index.ts", test: "vitest run", migrate: "tsx scripts/migrate.ts" } }, null, 2) + "\n", now - 2 * 24 * h),
        "tsconfig.json": file('{\n  "compilerOptions": { "strict": true, "target": "es2022" }\n}\n', now - 60 * 24 * h),
        "screenshot.png": file(fromBase64(DEMO_PNG), now - 26 * h),
        "build.log": file(Array.from({ length: 60 }, (_, i) => `[${String(i).padStart(3, "0")}] compiled module ${i} in ${10 + ((i * 7) % 40)} ms`).join("\n") + "\n", now - 3 * h),
        docs: folder({ "api.md": file("# API\n\n`GET /v1/health`\n", now - 9 * 24 * h), "limits.md": file("# Rate limits\n\n100 requests a minute per IP.\n", now - 20 * MIN) }, now - 20 * MIN),
        src: folder(
          {
            "app.ts": file('import express from "express";\n\nexport const app = express();\n', now - 8 * MIN),
            "index.ts": file('import { app } from "./app";\n\napp.listen(3000);\n', now - 30 * 24 * h),
            middleware: folder({ "auth.ts": file("export function authenticate() {}\n", now - 12 * 24 * h), "rate-limit.ts": file(RATE_LIMIT_TS + "\n", now - 7 * MIN) }, now - 7 * MIN),
            routes: folder({ "health.ts": file("// health\n", now - 40 * MIN), "v1.ts": file("// v1\n", now - 14 * 24 * h) }, now - 40 * MIN),
          },
          now - 7 * MIN,
        ),
      },
      now - 7 * MIN,
    );

  const root: FsNode = folder({}, now);
  let at = root as FsNode & { dir: true };
  for (const part of home.split("/").filter(Boolean)) {
    const next = folder({}, now - 24 * h) as FsNode & { dir: true };
    at.children[part] = next;
    at = next;
  }
  for (const name of ["api", "web", "infra", "mobile-app", "docs"]) at.children[name] = project(name);
  (root as FsNode & { dir: true }).children.tmp = folder({}, now);
  return root;
}

function fromBase64(b64: string): Uint8Array {
  const bin = globalThis.atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------------------------------------------------------------------------------------------
// The session

type MockPane = { address: string; machine: string | null; space: string; tab: string; title: string; cwd: string; path: string; program: Program; status?: Status; detail?: string; since?: number; read?: boolean };

const leaf = (terminal: string, weight = 1): LayoutNode => ({ id: `n-${terminal}`, type: "terminal", weight, terminal });
const split = (type: "row" | "column", children: LayoutNode[], weight = 1): LayoutNode => ({ id: uid("n"), type, weight, children });

export class MockSession implements HerdrSession {
  state: SessionState = { kind: "connecting" };
  world: World = { machines: [], spaces: [], agents: [], panes: [], connected: false };

  private subs = new Set<() => void>();
  private timers = new Set<ReturnType<typeof setTimeout>>();
  private machines: Machine[];
  private spaces: Space[];
  private panes = new Map<string, MockPane>();
  private feeds = new Map<string, MockFeed>();
  private fs = new Map<string, FsNode>();
  private loads = new Map<string, MachineLoad>();
  private closed = false;
  private nextTerm = 40;
  /** working agents: what stops their stream */
  private streams = new Map<string, () => void>();
  private activities = new Map<string, ReturnType<typeof setInterval>>();

  constructor() {
    const now = Date.now();
    this.machines = [
      { name: null, label: "server-1", connected: true },
      { name: "laptop", connected: true },
      { name: "gpu-box", connected: false },
    ];

    const P = (p: Omit<MockPane, "path"> & { path?: string }) => this.panes.set(p.address, { ...p, path: p.path ?? p.cwd.replace("~", p.machine === "laptop" ? "/Users/dev" : "/home/dev") });

    P({ address: "t1", machine: null, space: "s-api", tab: "tab-api-1", title: "Add rate limiting to the public API", cwd: "~/api", program: CLAUDE, status: "blocked", detail: "Add rate limiting to the public API", since: now - 2 * MIN, read: false });
    P({ address: "t2", machine: null, space: "s-api", tab: "tab-api-1", title: "npm test", cwd: "~/api", program: NODE });
    P({ address: "t3", machine: null, space: "s-api", tab: "tab-api-1", title: "zsh", cwd: "~/api/src", program: SHELL });
    P({ address: "t4", machine: null, space: "s-api", tab: "tab-api-2", title: "server", cwd: "~/api", program: NODE });
    P({ address: "t9", machine: null, space: "s-api", tab: "tab-api-3", title: "Write the changelog for 1.4", cwd: "~/api", program: CLAUDE, status: "done", detail: "Write the changelog for 1.4", since: now - 48 * MIN, read: true });
    P({ address: "t5", machine: null, space: "s-web", tab: "tab-web-1", title: "Split up the checkout form", cwd: "~/web", program: CLAUDE, status: "working", detail: "Split up the checkout form", since: now - 6 * MIN, read: false });
    P({ address: "t6", machine: null, space: "s-web", tab: "tab-web-2", title: "next dev", cwd: "~/web", program: NEXT });
    P({ address: "t7", machine: null, space: "s-web", tab: "tab-web-2", title: "nvim", cwd: "~/web/components", program: NVIM });
    P({ address: "t8", machine: null, space: "s-infra", tab: "tab-infra-1", title: "Fix the doubled backup cron", cwd: "~/infra", program: CODEX, status: "done", detail: "Fix the doubled backup cron", since: now - 31 * MIN, read: false });
    P({ address: "laptop/t2", machine: "laptop", space: "s-mobile", tab: "tab-mobile-1", title: "Fix the push notification crash", cwd: "~/mobile-app", program: CLAUDE, status: "working", detail: "Fix the push notification crash", since: now - 3 * MIN, read: false });
    P({ address: "laptop/t3", machine: "laptop", space: "s-mobile", tab: "tab-mobile-1", title: "zsh", cwd: "~/mobile-app", program: SHELL });
    P({ address: "laptop/t6", machine: "laptop", space: "s-docs", tab: "tab-docs-1", title: "Proofread getting started", cwd: "~/docs", program: CLAUDE, status: "blocked", detail: "Proofread getting started", since: now - 11 * MIN, read: false });
    P({ address: "laptop/t7", machine: "laptop", space: "s-docs", tab: "tab-docs-2", title: "Compare the two outlines", cwd: "~/docs", program: GEMINI, status: "idle", detail: "Compare the two outlines", since: now - 26 * 60 * MIN, read: true });
    P({ address: "gpu-box/t1", machine: "gpu-box", space: "s-train", tab: "tab-train-1", title: "train.py", cwd: "~/training", program: PYTHON });

    const T = (id: string, name: string, root: LayoutNode): Tab => ({ id, name, root });
    this.spaces = [
      { id: "s-api", name: "api", machine: null, color: "ansi4", git: { repo: "api", branch: "feat/rate-limits" }, tabs: [
        T("tab-api-1", "claude", split("row", [leaf("t1", 3), split("column", [leaf("t2"), leaf("t3")], 2)])),
        T("tab-api-2", "server", leaf("t4")),
        T("tab-api-3", "changelog", leaf("t9")),
      ] },
      { id: "s-web", name: "web", machine: null, color: "ansi5", git: { repo: "web", branch: "main" }, tabs: [
        T("tab-web-1", "claude", leaf("t5")),
        T("tab-web-2", "dev", split("row", [leaf("t6"), leaf("t7")])),
      ] },
      { id: "s-infra", name: "infra", machine: null, color: "ansi3", git: { repo: "infra", branch: "fix/backup-cron" }, tabs: [T("tab-infra-1", "codex", leaf("t8"))] },
      { id: "s-mobile", name: "mobile-app", machine: "laptop", color: "ansi2", git: { repo: "mobile-app", branch: "release/1.4" }, tabs: [T("tab-mobile-1", "claude", split("column", [leaf("laptop/t2", 3), leaf("laptop/t3", 1)]))] },
      { id: "s-docs", name: "docs", machine: "laptop", color: "ansi1", git: { repo: "docs", branch: "main" }, tabs: [T("tab-docs-1", "claude", leaf("laptop/t6")), T("tab-docs-2", "gemini", leaf("laptop/t7"))] },
      { id: "s-train", name: "training", machine: "gpu-box", color: "ansi6", git: { repo: "training" }, tabs: [T("tab-train-1", "train", leaf("gpu-box/t1"))] },
    ];

    const api = apiTranscript(now);
    this.feeds.set("t1", new MockFeed(api.messages, { prompt: api.prompt, earlier: api.earlier }));
    this.feeds.set("t5", new MockFeed(webTranscript(now)));
    this.feeds.set("t8", new MockFeed(infraTranscript(now)));
    this.feeds.set("t9", new MockFeed([
      user(now - 55 * MIN, "Write the changelog for 1.4 from the merged pull requests."),
      assistant(now - 48 * MIN, [
        tool("Bash", "git log v1.3.0..HEAD --merges --oneline", { command: "git log v1.3.0..HEAD --merges --oneline" }, "a41c9e2 Merge pull request #212 health sha\n7be0d13 Merge pull request #209 pagination cursors\n19f4a70 Merge pull request #204 faster cold start"),
        text("## 1.4.0\n\n### Added\n- Build SHA in `/health` (#212)\n- Cursor pagination on list endpoints (#209)\n\n### Changed\n- Cold start is about **40% faster** (#204)\n\nSaved to `CHANGELOG.md`."),
      ]),
    ]));
    this.feeds.set("laptop/t2", new MockFeed(mobileTranscript(now)));
    this.feeds.set("laptop/t6", new MockFeed(docsTranscript(now)));

    const SONNET = "claude-sonnet-5";
    this.feed("t1").set({
      meta: { model: "claude-opus-5", contextPct: 62, mode: "default" },
      todos: [
        { text: "Add the rateLimit middleware", status: "completed" },
        { text: "Mount it on /v1 after authenticate", status: "completed" },
        { text: "Per-key override column and migration", status: "in_progress" },
        { text: "Make the override test pass", status: "pending" },
        { text: "Document the limits", status: "pending" },
      ],
    });
    this.feed("t5").set({
      meta: { model: SONNET, contextPct: 87, mode: "acceptEdits" },
      todos: [
        { text: "Extract AddressFields", status: "completed" },
        { text: "Extract PaymentFields", status: "completed" },
        { text: "Extract OrderSummary", status: "in_progress" },
        { text: "Run the checkout tests", status: "pending" },
      ],
    });
    this.feed("t9").set({ meta: { model: SONNET, contextPct: 18, mode: "default" } });
    this.feed("laptop/t2").set({ meta: { model: "claude-opus-5", contextPct: 34, mode: "plan" } });
    this.feed("laptop/t6").set({ meta: { model: SONNET, contextPct: 9, mode: "default" } });
    // a question with several answers allowed (AskUserQuestion)
    this.feed("laptop/t6").setPrompt({
      question: "Which pages should I proofread next?",
      options: [
        { label: "API reference", keys: ["1"] },
        { label: "Webhooks", keys: ["2"] },
        { label: "Rate limits", keys: ["3"] },
        { label: "Changelog", keys: ["4"] },
      ],
      multiSelect: true,
      submitKeys: ["enter"],
      tellInsteadKeys: ["5"],
    });

    this.fs.set("", demoTree(now, "/home/dev"));
    this.fs.set("laptop", demoTree(now, "/Users/dev"));
    this.loads.set("", { cpu: 23, mem: 61, disk: 48 });
    this.loads.set("laptop", { cpu: 41, mem: 72, disk: 83 });

    this.rebuild();
    this.later(700, () => {
      this.state = { kind: "connected", version: "0.1.21" };
      this.rebuild();
      this.streamScript("t5", WEB_STREAM, 2600);
      this.streamLoop("laptop/t2");
      this.startActivity("t5", 372);
      this.startActivity("laptop/t2", 184);
    });
  }

  // -- plumbing

  subscribe(cb: () => void) {
    this.subs.add(cb);
    return () => void this.subs.delete(cb);
  }

  private later(ms: number, fn: () => void) {
    const t = setTimeout(() => {
      this.timers.delete(t);
      if (!this.closed) fn();
    }, ms);
    this.timers.add(t);
    return () => {
      clearTimeout(t);
      this.timers.delete(t);
    };
  }

  /** Demo only: show another connection state (the preview uses it for the banner). */
  setDemoState(state: SessionState) {
    this.state = state;
    this.rebuild();
  }

  private rebuild() {
    const spaceName = new Map(this.spaces.map((s) => [s.id, s.name]));
    const connected = (m: string | null) => this.machines.find((x) => x.name === m)?.connected ?? false;
    const tabs = (s: Space): Tab[] =>
      s.tabs.map((t) => {
        const inTab = terminals(t.root).map((a) => this.panes.get(a)).filter((p): p is MockPane => !!p);
        const agent = inTab.find((p) => p.status);
        return { ...t, program: (agent ?? inTab[0])?.program, status: agent?.status };
      });
    const agents: Agent[] = [];
    const panes: Pane[] = [];
    for (const p of this.panes.values()) {
      if (!connected(p.machine)) continue;
      panes.push({ id: p.address, tab: p.tab, title: p.title, cwd: p.cwd, path: p.path, program: p.program, status: p.status });
      if (p.status)
        agents.push({ address: p.address, machine: p.machine, space: p.space, spaceName: spaceName.get(p.space) ?? "", tab: p.tab, detail: p.detail ?? p.title, program: p.program, status: p.status, since: p.since ?? 0, read: p.read ?? true });
    }
    this.world = {
      machines: this.machines.map((m) => ({ ...m })),
      spaces: this.spaces.map((s) => ({ ...s, tabs: tabs(s) })),
      agents,
      panes,
      connected: this.state.kind === "connected",
    };
    for (const cb of this.subs) cb();
  }

  private setStatus(address: string, status: Status, read = false) {
    const p = this.panes.get(address);
    if (!p) return;
    p.status = status;
    p.since = Date.now();
    p.read = read;
    if (status === "working") this.startActivity(address, 0);
    else this.stopActivity(address);
    this.rebuild();
  }

  /** The live status line of a working agent, as Claude Code prints it: a verb, the seconds, the tokens. */
  private startActivity(address: string, already: number) {
    this.stopActivity(address);
    const verbs = ["Herding…", "Pondering…", "Wrangling…", "Stitching…", "Untangling…"];
    const began = Date.now() - already * 1000;
    const tick = () => {
      const f = this.feed(address);
      const secs = Math.floor((Date.now() - began) / 1000);
      const last = f.messages[f.messages.length - 1]?.blocks.slice(-1)[0];
      f.setActivity({
        line: verbs[Math.floor(secs / 7) % verbs.length]!,
        elapsed: secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m ${String(secs % 60).padStart(2, "0")}s`,
        detail: `↓ ${(0.4 + secs * 0.06).toFixed(1)}k tokens`,
        tool: last?.kind === "tool" && !last.result ? `${last.name}(${last.summary})` : undefined,
      });
      // the answer being written on the screen, a few words more each second (the transcript gets it at the end)
      const words = PARTIAL.split(" ");
      const shown = Math.min(words.length, 4 + (secs % 24) * 3);
      f.set({ partial: last?.kind === "tool" && !last.result ? null : words.slice(0, shown).join(" ") });
    };
    tick();
    this.activities.set(address, setInterval(tick, 1000));
  }

  private stopActivity(address: string) {
    const t = this.activities.get(address);
    if (t) clearInterval(t);
    this.activities.delete(address);
    this.feeds.get(address)?.setActivity(null);
    this.feeds.get(address)?.set({ partial: null });
  }

  private feed(address: string): MockFeed {
    let f = this.feeds.get(address);
    if (!f) {
      const pane = this.panes.get(address);
      f = new MockFeed([], { available: pane?.program.key === "claude" });
      this.feeds.set(address, f);
    }
    f.onChoose = (index, text) => this.choose(address, index, text);
    return f;
  }

  // -- streaming

  /** Types `full` into the last message's last text block, a few words at a time. */
  private typeText(address: string, before: ChatBlock[], full: string, done: () => void) {
    const f = this.feed(address);
    const words = full.split(/(?<=\s)/);
    let n = 0;
    let stopped = false;
    let cancel = () => {};
    const step = () => {
      if (stopped) return;
      n = Math.min(words.length, n + 2 + Math.floor(Math.random() * 3));
      f.patchLast([...before, { kind: "text", text: words.slice(0, n).join("") }]);
      if (n >= words.length) return done();
      cancel = this.later(45 + Math.random() * 50, step);
    };
    step();
    return () => {
      stopped = true;
      cancel();
    };
  }

  /** Plays a list of blocks into one new assistant message, then marks the agent done. */
  private streamScript(address: string, script: ((ChatBlock & { kind: "text" | "tool" }) | { pause: number })[], gap: number) {
    const f = this.feed(address);
    let i = 0;
    let stopInner = () => {};
    let stopped = false;
    let blocks: ChatBlock[] = [];
    f.push(assistant(Date.now(), []));
    const next = () => {
      if (stopped) return;
      const item = script[i++];
      if (!item) {
        this.streams.delete(address);
        this.setStatus(address, "done");
        return;
      }
      if ("pause" in item) {
        stopInner = this.later(item.pause, next);
      } else if (item.kind === "text") {
        const before = blocks;
        stopInner = this.typeText(address, before, item.text, () => {
          blocks = [...before, item];
          stopInner = this.later(gap, next);
        });
      } else {
        // a tool call shows first without its result, then the result arrives
        const pending: ChatBlock = { ...item, result: undefined };
        f.patchLast([...blocks, pending]);
        stopInner = this.later(gap * 0.6, () => {
          blocks = [...blocks, item];
          f.patchLast(blocks);
          stopInner = this.later(gap * 0.5, next);
        });
      }
    };
    stopInner = this.later(gap * 0.5, next);
    this.streams.set(address, () => {
      stopped = true;
      stopInner();
    });
  }

  /** An agent that keeps working: a new step every few seconds until interrupted. */
  private streamLoop(address: string) {
    const steps: (ChatBlock & { kind: "text" | "tool" })[] = [
      tool("Edit", "src/push/listener.ts", { file_path: "/Users/dev/mobile-app/src/push/listener.ts", old_string: "router.push(r.notification.request.content.data.url);", new_string: "pending.current = r.notification.request.content.data.url;" }, "The file was updated.") as ChatBlock & { kind: "tool" },
      tool("Edit", "src/app/_layout.tsx", { file_path: "/Users/dev/mobile-app/src/app/_layout.tsx", old_string: "useEffect(() => {}, []);", new_string: "useEffect(() => {\n  if (ready && pending.current) router.push(pending.current);\n}, [ready]);" }, "The file was updated.") as ChatBlock & { kind: "tool" },
      { kind: "text", text: "The URL from the notification is kept until the root layout is ready, then opened. Building a debug app to try it on the simulator." },
      tool("Bash", "npx expo run:ios --device 'iPhone 17'", { command: "npx expo run:ios --device 'iPhone 17'", description: "Build and run on the simulator" }) as ChatBlock & { kind: "tool" },
    ];
    this.streamScript(address, [...steps, { pause: 3_600_000 }], 3200);
  }

  // -- HerdrSession

  async do(cmd: LayoutCommand): Promise<void> {
    await wait(120);
    const findTab = (id: string) => {
      for (const s of this.spaces) {
        const i = s.tabs.findIndex((t) => t.id === id);
        if (i >= 0) return { space: s, index: i, tab: s.tabs[i]! };
      }
      throw new Error("That tab is gone");
    };
    switch (cmd.command) {
      case "space.new": {
        if (!this.machines.find((m) => m.name === cmd.args.machine)?.connected) throw new Error("That machine is offline");
        const colors = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
        const id = uid("s-new");
        const space: Space = { id, name: `space-${this.spaces.length + 1}`, machine: cmd.args.machine, color: colors[this.spaces.length % colors.length]!, git: {}, tabs: [] };
        this.spaces.push(space);
        this.addTab(space);
        break;
      }
      case "tab.new": {
        const space = this.spaces.find((s) => s.id === cmd.args.space);
        if (!space) throw new Error("That space is gone");
        this.addTab(space);
        break;
      }
      case "tab.close": {
        const { space, index, tab } = findTab(cmd.args.id);
        for (const a of terminals(tab.root)) {
          this.streams.get(a)?.();
          this.panes.delete(a);
        }
        space.tabs.splice(index, 1);
        if (!space.tabs.length) this.spaces = this.spaces.filter((s) => s !== space);
        break;
      }
      case "space.rename": {
        const s = this.spaces.find((x) => x.id === cmd.args.id);
        if (s && cmd.args.name.trim()) s.name = cmd.args.name.trim();
        break;
      }
      case "tab.rename": {
        const { tab } = findTab(cmd.args.id);
        if (cmd.args.name.trim()) tab.name = cmd.args.name.trim();
        break;
      }
      case "agent.unread": {
        const p = this.panes.get(cmd.args.terminal);
        if (p) p.read = false;
        break;
      }
      case "space.move": {
        // `to` = the position among the spaces of the same machine
        const s = this.spaces.find((x) => x.id === cmd.args.id);
        if (!s) break;
        const same = this.spaces.filter((x) => x.machine === s.machine);
        const others = this.spaces.filter((x) => x.machine !== s.machine);
        const rest = same.filter((x) => x !== s);
        rest.splice(Math.max(0, Math.min(rest.length, cmd.args.to)), 0, s);
        this.spaces = [...others, ...rest].sort((a, b) => this.machineIndex(a.machine) - this.machineIndex(b.machine));
        break;
      }
      case "tab.move": {
        const { space, index, tab } = findTab(cmd.args.id);
        space.tabs.splice(index, 1);
        space.tabs.splice(Math.max(0, Math.min(space.tabs.length, cmd.args.to)), 0, tab);
        break;
      }
      case "pane.swap": {
        const a = this.panes.get(cmd.args.pane);
        const b = this.panes.get(cmd.args.target);
        if (!a || !b) throw new Error("That pane is gone");
        for (const s of this.spaces)
          for (const t of s.tabs)
            walk(t.root, (n) => {
              if (n.terminal === a.address) n.terminal = b.address;
              else if (n.terminal === b.address) n.terminal = a.address;
            });
        [a.tab, b.tab] = [b.tab, a.tab];
        [a.space, b.space] = [b.space, a.space];
        break;
      }
    }
    this.rebuild();
  }

  private machineIndex(name: string | null) {
    return this.machines.findIndex((m) => m.name === name);
  }

  private addTab(space: Space) {
    const n = `t${this.nextTerm++}`;
    const address = space.machine ? `${space.machine}/${n}` : n;
    const home = space.machine === "laptop" ? "/Users/dev" : "/home/dev";
    const tabId = uid("tab-new");
    this.panes.set(address, { address, machine: space.machine, space: space.id, tab: tabId, title: "zsh", cwd: "~", path: home, program: SHELL });
    space.tabs.push({ id: tabId, name: "zsh", root: leaf(address) });
  }

  chat(address: string): ChatFeed {
    return this.feed(address);
  }

  async send(address: string, textIn: string): Promise<void> {
    const body = textIn.trim();
    if (!body) return;
    await wait(80);
    const pane = this.panes.get(address);
    if (!pane) throw new Error("That terminal is gone");
    const f = this.feed(address);
    if (!pane.status) return; // a shell: the text went to the terminal
    // slash commands act on the session, they are not prompts
    if (body.startsWith("/")) {
      const [command, arg] = body.split(/\s+/);
      await wait(500);
      if (command === "/clear") {
        f.messages = [];
        f.set({ todos: null, meta: f.meta ? { ...f.meta, contextPct: 0 } : null });
        f.emit();
      } else if (command === "/compact") {
        f.push({ id: uid("m"), role: "system", time: Date.now(), blocks: [{ kind: "text", text: "Conversation compacted" }] });
        f.set({ meta: f.meta ? { ...f.meta, contextPct: 12 } : null });
      } else if (command === "/model" && arg) {
        f.push({ id: uid("m"), role: "system", time: Date.now(), blocks: [{ kind: "text", text: `Model set to ${arg}` }] });
        f.set({ meta: { ...(f.meta ?? {}), model: arg === "default" ? "claude-sonnet-5" : `claude-${arg}-5` } });
      }
      return;
    }
    this.streams.get(address)?.();
    f.setPrompt(null);
    f.push(user(Date.now(), body));
    pane.detail = pane.detail ?? body;
    this.setStatus(address, "working");
    this.later(900, () => {
      f.push(assistant(Date.now(), [thinking("Let me look at what was asked and check the code around it before answering.")]));
      this.later(1100, () => {
        const before: ChatBlock[] = [
          thinking("Let me look at what was asked and check the code around it before answering."),
          tool("Bash", "git status --short", { command: "git status --short" }, " M src/app.ts\n?? src/middleware/rate-limit.ts"),
        ];
        const stop = this.typeText(address, before, REPLY_STREAM, () => {
          this.streams.delete(address);
          this.setStatus(address, "done");
        });
        this.streams.set(address, stop);
      });
    });
  }

  async look(address: string) {
    const agent = this.panes.get(address)?.program.key === "claude";
    return agent ? { text: "", box: "" } : { text: "" };
  }

  async sendQueued(): Promise<void> {
    await wait(60);
  }

  async keys(address: string, keys: string[]): Promise<void> {
    await wait(60);
    const f = this.feed(address);
    if (!f.prompt) {
      // no menu open: shift+tab cycles the permission mode, as in Claude Code
      if (keys.join() === "shift+tab" && f.meta) {
        const modes = ["default", "acceptEdits", "plan"];
        f.set({ meta: { ...f.meta, mode: modes[(modes.indexOf(f.meta.mode ?? "default") + 1) % modes.length] } });
      }
      return;
    }
    if (f.prompt.multiSelect) {
      // an option's keys only toggle it; the submit keys send the answer
      if (keys.join() !== (f.prompt.submitKeys ?? ["enter"]).join()) return;
      f.setPrompt(null);
      this.setStatus(address, "working");
      this.later(1600, () => {
        f.push(assistant(Date.now(), [text("Got it. I'll proofread those pages next and list what I change in each.")]));
        this.setStatus(address, "done");
      });
      return;
    }
    const picked = f.prompt.options.find((o) => o.keys.join() === keys.join());
    f.setPrompt(null);
    const last = f.messages[f.messages.length - 1];
    const blocks = last?.blocks ?? [];
    const pending = blocks[blocks.length - 1];
    if (!picked || keys[0] === "3" || keys[0] === "esc") {
      if (pending?.kind === "tool") f.patchLast([...blocks.slice(0, -1), { ...pending, result: { text: "The user doesn't want to proceed with this tool use.", isError: true } }]);
      this.setStatus(address, "idle");
      return;
    }
    this.setStatus(address, "working");
    this.later(1400, () => {
      const done: ChatBlock[] = pending?.kind === "tool" ? [...blocks.slice(0, -1), { ...pending, result: { text: "> api@1.4.0 migrate\n> tsx scripts/migrate.ts --name add_rate_limit_overrides\n\nCreated migrations/0042_add_rate_limit_overrides.sql", isError: false } }] : blocks;
      f.patchLast(done);
      this.later(700, () => {
        const stop = this.typeText(
          address,
          done,
          "The migration is in place:\n\n```sql\nALTER TABLE api_keys ADD COLUMN rate_limit integer;\n```\n\nA `NULL` means the default of 100 a minute. All five tests pass now, and the override is read from the key on every request.",
          () => {
            this.streams.delete(address);
            this.setStatus(address, "done");
          },
        );
        this.streams.set(address, stop);
      });
    });
  }

  async interrupt(address: string): Promise<void> {
    await wait(60);
    this.streams.get(address)?.();
    this.streams.delete(address);
    const f = this.feed(address);
    f.setPrompt(null);
    if (this.panes.get(address)?.status === "working") {
      f.push({ id: uid("m"), role: "system", time: Date.now(), blocks: [{ kind: "text", text: "Interrupted" }] });
      this.setStatus(address, "idle", true);
    }
  }

  /** ChatFeed.choose: pick an option, or (with text) say no and tell the agent what to do instead. */
  private async choose(address: string, index: number | null, textIn?: string): Promise<void> {
    const f = this.feed(address);
    const prompt = f.prompt;
    if (!prompt) {
      if (textIn) await this.send(address, textIn);
      return;
    }
    if (textIn) {
      const last = f.messages[f.messages.length - 1];
      const pending = last?.blocks[last.blocks.length - 1];
      if (pending?.kind === "tool" && !pending.result) f.patchLast([...last!.blocks.slice(0, -1), { ...pending, result: { text: "The user doesn't want to proceed with this tool use.", isError: true } }]);
      f.setPrompt(null);
      return this.send(address, textIn);
    }
    const option = index === null ? undefined : prompt.options[index];
    if (option) await this.keys(address, option.keys);
  }

  wake() {}

  async refresh(): Promise<void> {
    await wait(450);
    this.rebuild();
  }

  async markSeen(address: string): Promise<void> {
    await wait(60);
    const p = this.panes.get(address);
    if (!p || p.read) return;
    p.read = true;
    this.rebuild();
  }

  async startAgent(opts: { space?: string; machine?: string | null; folder: string; program: "claude" | "claude-resume" | "codex" | "shell"; prompt?: string }): Promise<string> {
    await wait(500);
    let space = this.spaces.find((x) => x.id === opts.space);
    if (!space) {
      const machine = opts.machine ?? null;
      space = { id: uid("s-new"), name: opts.folder.split("/").filter(Boolean).pop() ?? "space", machine, color: "ansi6", git: {}, tabs: [] };
      this.spaces.push(space);
    }
    const n = `t${this.nextTerm++}`;
    const address = space.machine ? `${space.machine}/${n}` : n;
    const tabId = uid("tab-new");
    const program = opts.program === "codex" ? CODEX : opts.program === "shell" ? SHELL : CLAUDE;
    const agent = opts.program !== "shell";
    this.panes.set(address, { address, machine: space.machine, space: space.id, tab: tabId, title: opts.prompt ?? program.name, cwd: opts.folder, path: opts.folder.replace("~", space.machine === "laptop" ? "/Users/dev" : "/home/dev"), program, status: agent ? "idle" : undefined, detail: agent ? opts.prompt ?? "New session" : undefined, since: Date.now(), read: true });
    space.tabs.push({ id: tabId, name: program.key, root: leaf(address) });
    if (agent) this.feeds.set(address, new MockFeed([]));
    this.rebuild();
    if (agent && opts.prompt) this.later(300, () => void this.send(address, opts.prompt!));
    return address;
  }

  async search(query: string, opts?: { address?: string; limit?: number; onLocal?: (hits: SearchHit[]) => void }): Promise<SearchHit[]> {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    // the copies on the phone first (here: the feeds), then "the machines" a moment later
    const local: SearchHit[] = [];
    for (const [address, f] of this.feeds) {
      if (opts?.address && opts.address !== address) continue;
      const pane = this.panes.get(address);
      local.push(...searchMessages(f.messages, query, { address, sessionId: this.resumed.get(address) ?? "s-current", machine: pane?.machine ?? null }, opts?.limit ?? 50));
    }
    local.sort((a, b) => b.time - a.time).splice(opts?.limit ?? 50);
    opts?.onLocal?.(local);
    await wait(500);
    const hits: SearchHit[] = [];
    for (const [address, f] of this.feeds) {
      if (opts?.address && opts.address !== address) continue;
      const pane = this.panes.get(address);
      for (const m of f.messages)
        for (const b of m.blocks) {
          const body = b.kind === "text" ? b.text : b.kind === "tool" ? `${b.name} ${b.summary}` : "";
          const at = body.toLowerCase().indexOf(q);
          if (at < 0) continue;
          hits.push({ address, sessionId: this.resumed.get(address) ?? "s-current", title: pane?.detail ?? pane?.title, machine: pane?.machine ?? null, text: body.slice(Math.max(0, at - 60), at + 140).replace(/\s+/g, " ").trim(), time: m.time });
        }
    }
    return mergeHits(local, hits.sort((a, b) => b.time - a.time).slice(0, opts?.limit ?? 50), query);
  }

  async commands(address: string): Promise<SlashCommand[]> {
    await wait(250);
    if (!this.panes.get(address)?.status) return [];
    return [
      { name: "/clear", description: "Start a fresh conversation", source: "builtin" },
      { name: "/compact", description: "Summarize the conversation to free up context", source: "builtin" },
      { name: "/resume", description: "Pick up a past session", source: "builtin" },
      { name: "/model", description: "Switch the model", source: "builtin" },
      { name: "/review", description: "Review the current changes", source: "builtin" },
      { name: "/init", description: "Write a CLAUDE.md for this project", source: "builtin" },
      { name: "/memory", description: "Edit the memory files", source: "builtin" },
      { name: "/cost", description: "Show what this session has used", source: "builtin" },
      { name: "/release-notes", description: "Draft release notes from the merged pull requests", source: "project" },
      { name: "/migrate", description: "Create and check a database migration", source: "project" },
      { name: "/standup", description: "Summarize yesterday's commits for the standup", source: "user" },
      { name: "/code-review", description: "Review a pull request for bugs and cleanups", source: "skill" },
      { name: "/pdf", description: "Read, fill and make PDF files", source: "skill" },
    ];
  }

  snapshot(): SessionSnapshot {
    const chats: Record<string, ChatMessage[]> = {};
    for (const [address, f] of this.feeds) chats[address] = f.messages.slice(-30);
    return { savedAt: Date.now(), world: this.world, chats };
  }

  async registerPush(): Promise<void> {
    await wait(200);
  }
  async unregisterPush(): Promise<void> {
    await wait(80);
  }


  async sessions(address: string): Promise<PastSession[]> {
    await wait(500);
    const pane = this.panes.get(address);
    if (pane?.program.key !== "claude") return [];
    const now = Date.now();
    const h = 3600_000;
    const current = this.resumed.get(address) ?? "s-current";
    const list: PastSession[] = [
      { id: "s-current", title: pane.detail ?? pane.title, lastPrompt: "Add rate limiting to the public API. 100 requests a minute per IP, and API keys should be able to have their own limit.", mtime: now - 2 * MIN, messages: 14 },
      { id: "s-health", title: "Build SHA in the health endpoint", lastPrompt: "Good. Add the build SHA to that response.", mtime: now - 5 * h, messages: 9 },
      { id: "s-cursor", title: "Cursor pagination for list endpoints", lastPrompt: "Use opaque cursors, not offsets. Keep the old page parameter working for one more release.", mtime: now - 26 * h, messages: 41 },
      { id: "s-cold", title: "Why is the cold start so slow?", lastPrompt: "Profile the startup and tell me the three biggest costs before changing anything.", mtime: now - 2 * 24 * h, messages: 23 },
      { id: "s-flaky", title: "Flaky auth test on CI", lastPrompt: "It only fails on the second shard. Find out why.", mtime: now - 3 * 24 * h, messages: 17 },
      { id: "s-deps", title: "Upgrade the dependencies", lastPrompt: "Only minor and patch versions. Run the tests after each group.", mtime: now - 6 * 24 * h, messages: 32 },
      { id: "s-docs", title: "Document the webhooks", lastPrompt: "Write docs/webhooks.md from the handler code, with one example per event.", mtime: now - 9 * 24 * h, messages: 12 },
      { id: "s-setup", title: "Set up the project", lastPrompt: "Install and run the tests once so we know where we stand.", mtime: now - 21 * 24 * h, messages: 6 },
    ];
    return list.map((p) => ({ ...p, current: p.id === current }));
  }

  /** the session each demo agent was switched to (default: "s-current") */
  private resumed = new Map<string, string>();

  async resume(address: string, sessionId: string): Promise<void> {
    await wait(200);
    const picked = (await this.sessions(address)).find((p) => p.id === sessionId);
    if (!picked) throw new Error("That session is gone");
    this.streams.get(address)?.();
    this.streams.delete(address);
    this.resumed.set(address, sessionId);
    const f = this.feed(address);
    // the agent switches a moment later, as the real one does
    this.later(700, () => {
      f.setPrompt(null);
      f.messages = [
        user(picked.mtime - 4 * MIN, picked.lastPrompt ?? picked.title),
        assistant(picked.mtime, [
          tool("Bash", "git status --short", { command: "git status --short" }, ""),
          text(`This is the session **${picked.title}**, picked up where it was left.\n\nThe working tree is clean. Tell me what to do next.`),
        ]),
      ];
      f.emit();
      const pane = this.panes.get(address);
      if (pane) pane.detail = picked.title;
      this.setStatus(address, "idle", true);
    });
  }

  async put(address: string, name: string, bytes: Uint8Array): Promise<string> {
    await wait(350);
    const machine = this.panes.get(address)?.machine ?? null;
    const tmp = this.node(machine, "/tmp");
    if (tmp?.dir) tmp.children[name] = file(bytes, Date.now());
    return `/tmp/${name}`;
  }

  async read(address: string): Promise<string> {
    await wait(120);
    return screenText(this.panes.get(address));
  }

  async attach(address: string, opts: { cols: number; rows: number; history?: number }): Promise<TermStream> {
    await wait(150);
    return demoAttach(address, opts);
  }

  async machineAdd(target: string, name?: string): Promise<void> {
    await wait(1200);
    const n = (name || target.split("@").pop() || target).trim();
    if (!n) throw new Error("Give the machine a target, like user@host");
    if (this.machines.some((m) => m.name === n)) throw new Error(`A machine named ${n} is already added`);
    this.machines.push({ name: n, connected: true });
    this.fs.set(n, demoTree(Date.now(), "/home/dev"));
    this.loads.set(n, { cpu: 8, mem: 35, disk: 22 });
    this.rebuild();
  }

  async machineRename(name: string, to: string): Promise<void> {
    await wait(200);
    const m = this.machines.find((x) => x.name === name);
    const next = to.trim();
    if (!m || !next) return;
    if (this.machines.some((x) => x.name === next)) throw new Error(`A machine named ${next} is already added`);
    m.name = next;
    for (const s of this.spaces) if (s.machine === name) s.machine = next;
    const re = (a: string) => (a.startsWith(`${name}/`) ? `${next}/${a.slice(name.length + 1)}` : a);
    const moved = new Map<string, MockPane>();
    for (const p of this.panes.values()) {
      if (p.machine === name) p.machine = next;
      p.address = re(p.address);
      moved.set(p.address, p);
    }
    this.panes = moved;
    this.feeds = new Map([...this.feeds].map(([k, v]) => [re(k), v]));
    for (const s of this.spaces) for (const t of s.tabs) walk(t.root, (n) => void (n.terminal &&= re(n.terminal)));
    for (const map of [this.fs, this.loads] as Map<string, unknown>[]) {
      if (map.has(name)) {
        map.set(next, map.get(name));
        map.delete(name);
      }
    }
    this.rebuild();
  }

  async machineRemove(name: string): Promise<void> {
    await wait(200);
    this.machines = this.machines.filter((m) => m.name !== name);
    this.spaces = this.spaces.filter((s) => s.machine !== name);
    for (const [a, p] of this.panes) if (p.machine === name) this.panes.delete(a);
    this.rebuild();
  }

  async hubPublicKey(): Promise<string> {
    await wait(150);
    return "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDemoKeyDemoKeyDemoKeyDemoKeyDemoKeyDemoKeyDemo herdr-core@server-1";
  }

  async machineLoad(machine: string | null): Promise<MachineLoad> {
    await wait(120);
    const l = this.loads.get(machine ?? "");
    if (!l || !this.machines.find((m) => m.name === machine)?.connected) throw new Error("That machine is offline");
    const drift = (v: number, by: number) => Math.round(Math.max(2, Math.min(97, v + (Math.random() - 0.5) * by)));
    const next = { cpu: drift(l.cpu, 14), mem: drift(l.mem, 3), disk: l.disk };
    this.loads.set(machine ?? "", next);
    return next;
  }

  // -- files

  private node(machine: string | null, path: string): FsNode | undefined {
    let at = this.fs.get(machine ?? "");
    for (const part of path.split("/").filter(Boolean)) {
      if (!at?.dir) return undefined;
      at = at.children[part];
    }
    return at;
  }

  async ls(machine: string | null, path: string): Promise<FileEntry[]> {
    await wait(220);
    const n = this.node(machine, path);
    if (!n) throw new Error(`No such folder: ${path}`);
    if (!n.dir) throw new Error(`Not a folder: ${path}`);
    const base = path === "/" ? "" : path.replace(/\/+$/, "");
    return Object.entries(n.children)
      .map(([name, c]) => ({ name, path: `${base}/${name}`, dir: c.dir, size: c.dir ? 0 : c.bytes.length, mtime: c.mtime }))
      .sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
  }

  async readFile(machine: string | null, path: string, opts?: { offset?: number; length?: number }): Promise<Uint8Array> {
    await wait(180);
    const n = this.node(machine, path);
    if (!n || n.dir) throw new Error(`No such file: ${path}`);
    const from = opts?.offset ?? 0;
    return n.bytes.slice(from, opts?.length === undefined ? undefined : from + opts.length);
  }

  async fileSize(machine: string | null, path: string): Promise<number> {
    await wait(60);
    const n = this.node(machine, path);
    if (!n || n.dir) throw new Error(`No such file: ${path}`);
    return n.bytes.length;
  }

  async upload(machine: string | null, dir: string, name: string, bytes: Uint8Array, onProgress?: (sent: number) => void): Promise<string> {
    const n = this.node(machine, dir);
    if (!n?.dir) throw new Error(`No such folder: ${dir}`);
    for (let i = 1; i <= 5; i++) {
      await wait(160);
      onProgress?.(Math.round((bytes.length * i) / 5));
    }
    let final = name;
    const dot = name.lastIndexOf(".");
    for (let i = 2; n.children[final]; i++) final = dot > 0 ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : `${name}-${i}`;
    n.children[final] = file(bytes, Date.now());
    return `${dir === "/" ? "" : dir}/${final}`;
  }

  async remove(machine: string | null, path: string): Promise<void> {
    await wait(200);
    const parts = path.split("/").filter(Boolean);
    if (parts.length < 2) throw new Error("Refusing to delete a top-level folder");
    const parent = this.node(machine, `/${parts.slice(0, -1).join("/")}`);
    if (!parent?.dir || !parent.children[parts[parts.length - 1]!]) throw new Error(`No such file: ${path}`);
    delete parent.children[parts[parts.length - 1]!];
  }

  async zip(machine: string | null, path: string): Promise<string> {
    await wait(900);
    const n = this.node(machine, path);
    if (!n?.dir) throw new Error(`Not a folder: ${path}`);
    const name = `${path.split("/").filter(Boolean).pop()}.zip`;
    const tmp = this.node(machine, "/tmp");
    // an empty zip archive (end of central directory only): the demo has nothing real to pack
    if (tmp?.dir) tmp.children[name] = file(new Uint8Array([0x50, 0x4b, 0x05, 0x06, ...new Array(18).fill(0)]), Date.now());
    return `/tmp/${name}`;
  }

  close() {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    for (const t of this.activities.values()) clearInterval(t);
    this.activities.clear();
    for (const stop of this.streams.values()) stop();
    this.streams.clear();
    this.state = { kind: "closed" };
    for (const cb of this.subs) cb();
  }
}

export function createMockSession(): HerdrSession {
  return new MockSession();
}

function walk(n: LayoutNode, fn: (n: LayoutNode) => void) {
  fn(n);
  for (const c of n.children ?? []) walk(c, fn);
}

function terminals(n: LayoutNode): string[] {
  const out: string[] = [];
  walk(n, (x) => void (x.terminal && out.push(x.terminal)));
  return out;
}

// ---------------------------------------------------------------------------------------------
// What a demo terminal shows

function screenText(pane?: MockPane): string {
  return screenAnsi(pane).replace(/\x1b\[[0-9;]*m/g, "").replace(/\r\n/g, "\n");
}

function screenAnsi(pane?: MockPane): string {
  const dim = "\x1b[38;5;245m";
  const blue = "\x1b[38;5;75m";
  const green = "\x1b[38;5;114m";
  const red = "\x1b[38;5;204m";
  const yellow = "\x1b[38;5;180m";
  const bold = "\x1b[1m";
  const off = "\x1b[0m";
  const prompt = `${blue}${pane?.cwd ?? "~"}${off} ${green}❯${off} `;
  const lines: string[] = [];
  switch (pane?.program.key) {
    case "claude":
      lines.push(
        `${yellow}✻${off} ${bold}Claude Code${off}`,
        `${dim}  ${pane.cwd}${off}`,
        "",
        `${dim}>${off} ${pane.detail ?? ""}`,
        "",
        `${green}●${off} I'll look at how requests reach the routes first.`,
        "",
        `${green}●${off} ${bold}Read${off}(src/app.ts)`,
        `${dim}  ⎿  Read 13 lines${off}`,
        "",
        `${green}●${off} ${bold}Bash${off}(npm test -- rate-limit)`,
        `${dim}  ⎿  ${off}${red}Tests  1 failed${off}${dim} | 4 passed (5)${off}`,
        "",
        pane.status === "blocked" ? `${yellow}Do you want to run this command?${off}` : `${yellow}✻${off} ${dim}Working… (esc to interrupt)${off}`,
        pane.status === "blocked" ? `${blue}❯ 1. Yes${off}` : "",
        pane.status === "blocked" ? `  2. Yes, and don't ask again` : "",
        pane.status === "blocked" ? `  3. No, tell Claude what to do differently` : "",
      );
      break;
    case "node":
      lines.push(
        `${prompt}npm test`,
        "",
        `${dim}> api@1.4.0 test${off}`,
        `${dim}> vitest run${off}`,
        "",
        ` ${green}✓${off} src/routes/health.test.ts ${dim}(6 tests) 41ms${off}`,
        ` ${green}✓${off} src/middleware/auth.test.ts ${dim}(11 tests) 63ms${off}`,
        ` ${red}❯${off} src/middleware/rate-limit.test.ts ${dim}(5 tests | ${off}${red}1 failed${off}${dim}) 88ms${off}`,
        `   ${red}× uses the key's own limit${off}`,
        `     ${dim}AssertionError: expected 429 to be 200${off}`,
        "",
        ` ${bold}Test Files${off}  ${red}1 failed${off} | ${green}17 passed${off} (18)`,
        ` ${bold}     Tests${off}  ${red}1 failed${off} | ${green}125 passed${off} (126)`,
        ` ${bold}  Duration${off}  4.12s`,
        "",
        prompt,
      );
      break;
    case "next":
      lines.push(`${prompt}npm run dev`, "", `  ${bold}▲ Next.js${off}`, `  ${dim}- Local:${off}   http://localhost:3000`, "", ` ${green}✓${off} Ready in 1.2s`, ` ${green}✓${off} Compiled /checkout in 340ms`, ` ${dim}GET /checkout 200 in 52ms${off}`);
      break;
    default:
      lines.push(
        `${prompt}git status --short`,
        ` ${red}M${off} src/app.ts`,
        `${red}??${off} src/middleware/rate-limit.ts`,
        `${prompt}ls`,
        `${blue}docs${off}  ${blue}src${off}  README.md  package.json  tsconfig.json`,
        prompt,
      );
  }
  return lines.join("\r\n");
}

// A small made-up screenshot (PNG, 720x440) for the demo's image message and file viewer.
const DEMO_PNG =
  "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";
