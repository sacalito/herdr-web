// herdr-web server: serves the web app and its API on 0.0.0.0:8080 (HERDR_WEB_HOST / HERDR_WEB_PORT).
// Login required (server/auth.ts: one user from .env, 30-day cookie), on top of Cloudflare Access.
// Self-contained: it needs only herdr-core (HC_BIN) and ssh; no Herdr app.
import { homedir } from "node:os";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import index from "../web/index.html";
import { hcBin } from "./hc/connection.ts";
import { Herdr, readSettings, writeSettings } from "./herdr.ts";
import { type TermData, termClose, termMessage, termOpen } from "./terminal.ts";
import { type HcData, hcClose, hcDrain, hcMessage, hcOpen } from "./hc-bridge.ts";
import { fileResponse, list, removePath, zipStart, zipState } from "./files.ts";
import { paneSwap, spaceMove, spaceNew, spaceRename, tabClose, tabMove, tabNew, tabRename } from "./layout.ts";
import { appendAt, makeDir, putFile, putInDir, putInFolder, safeRel } from "./upload.ts";
import { NAME, hashLine, login, logout, protector, signedIn } from "./auth.ts";
import { publicKey, push, subscribe, unsubscribe, watchAgents } from "./push.ts";
import { nativeOn, pushNative } from "./apns.ts";

const HOST = process.env.HERDR_WEB_HOST ?? "0.0.0.0";
const PORT = Number(process.env.HERDR_WEB_PORT ?? 8080);
const WEB = join(import.meta.dir, "..", "web");
// Your own key (./ssh, put there by the Docker entrypoint) when present, else one made here
const SSH_RSA = join(homedir(), ".ssh", "id_rsa");
const SSH_KEY = join(homedir(), ".ssh", "id_ed25519");

/** looking = the pane an open tab shows while it is visible and focused (no push for that one). */
type WsData = { kind: "world"; looking?: string | null } | TermData | HcData;
const protect = protector<WsData>();

/** ssh once with StrictHostKeyChecking=accept-new so a new host's key lands in known_hosts. `user@host:port` as hc takes it. */
async function acceptHostKey(target: string) {
  const m = /^(.*?):(\d+)$/.exec(target);
  const args = m ? ["-p", m[2]!, m[1]!] : [target];
  const p = Bun.spawn(["ssh", "-o", "StrictHostKeyChecking=accept-new", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", ...args, "true"], {
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  });
  await Promise.race([p.exited, Bun.sleep(15_000)]);
  p.kill();
}

const herdr = new Herdr();
const worldSockets = new Set<import("bun").ServerWebSocket<{ kind: "world"; looking?: string | null }>>();
herdr.start();

const server = Bun.serve({
  hostname: HOST,
  port: PORT,
  development: process.env.NODE_ENV !== "production" && { hmr: true, console: true },
  // files sent to terminals can be big ("send anything")
  maxRequestBodySize: 2 * 1024 * 1024 * 1024,
  idleTimeout: 255,
  // Every route needs the session except these: the page itself (code only, no data), login, health
  // and what installing to the home screen fetches. The WebSockets are checked in fetch() below.
  routes: protect({
    "/": index,
    "/api/health": () => Response.json({ ok: true, hc: herdr.current.connected }),
    "/api/login": { POST: login },
    "/api/logout": { POST: logout },
    // theme = the default theme for browsers that have not picked one (.env HERDR_WEB_THEME); name = HERDR_WEB_NAME
    "/api/me": (req) => {
      const theme = process.env.HERDR_WEB_THEME || undefined;
      return signedIn(req) ? Response.json({ ok: true, theme, name: NAME }) : Response.json({ error: "sign in", theme, name: NAME }, { status: 401 });
    },
    // the .env line for a new password (Settings > Password hash)
    "/api/hash": { POST: hashLine },
    "/api/world": () => Response.json(herdr.current),
    // Web Push (server/push.ts): the key to subscribe with, (un)subscribe this browser, a test to this browser
    "/api/push/key": () => Response.json({ publicKey: publicKey() }),
    "/api/push/subscribe": {
      POST: async (req) => {
        const { sub, label } = (await req.json().catch(() => ({}))) as { sub?: any; label?: string };
        try {
          subscribe(sub, label);
          return Response.json({ ok: true });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 400 });
        }
      },
    },
    "/api/push/unsubscribe": {
      POST: async (req) => {
        const { endpoint } = (await req.json().catch(() => ({}))) as { endpoint?: string };
        if (endpoint) unsubscribe(endpoint);
        return Response.json({ ok: true });
      },
    },
    "/api/push/test": {
      POST: async (req) => {
        const { endpoint } = (await req.json().catch(() => ({}))) as { endpoint?: string };
        if (!endpoint) return Response.json({ error: "no subscription" }, { status: 400 });
        const n = await push({ title: NAME, body: "Test notification: notifications work in this browser.", tag: "herdr-web:test" }, endpoint);
        return n ? Response.json({ ok: true }) : Response.json({ error: "this browser is not subscribed" }, { status: 404 });
      },
    },
    // Native push (server/apns.ts): a test to every phone in the push document; one line per phone back
    "/api/push/test-native": {
      POST: async () => {
        if (!nativeOn()) return Response.json({ error: "native push is off (HERDR_WEB_APNS_* in .env)" }, { status: 400 });
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core is not connected" }, { status: 503 });
        try {
          const devices = await pushNative(hc, { title: NAME, body: "Test notification: native push works.", kind: "test" });
          return Response.json({ ok: devices.some((d) => d.status === 200), devices });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // /api/load?m=server-1 (no m = this computer): CPU, memory and disk in percent
    "/api/load": async (req) => Response.json(await herdr.load(new URL(req.url).searchParams.get("m") || null)),
    // Files for a terminal (drop, paste, Attach): body = the file's bytes.
    // ?t=<terminal>&name=<file>                  -> beside the terminal
    // ?t=<terminal>&dir=<folder>&name=<rel path> -> inside a folder made by /api/put-dir
    "/api/put": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const t = q.get("t") ?? "";
        const name = q.get("name") ?? "";
        const dir = q.get("dir");
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!t) return Response.json({ error: "no terminal" }, { status: 400 });
        try {
          const bytes = new Uint8Array(await req.arrayBuffer());
          if (dir) {
            const rel = safeRel(name);
            if (!rel) return Response.json({ error: "bad path" }, { status: 400 });
            return Response.json({ path: await putInDir(hc, t, dir, rel, bytes) });
          }
          const file = name.split("/").pop() || "file";
          return Response.json({ path: await putFile(hc, t, file, bytes) });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Structure changes (new / rename / move / close), written by herdr-web into each machine's
    // layout (server/layout.ts): body {command, args}. Returns what it made ({space, tab, terminal}).
    "/api/do": {
      POST: async (req) => {
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        const { command, args = {} } = (await req.json().catch(() => ({}))) as { command?: string; args?: Record<string, any> };
        try {
          let made: unknown;
          switch (command) {
            case "space.new":
              made = await spaceNew(hc, args.machine || null, args.name ?? "");
              herdr.colorNewSpace((made as { space: string }).space);
              break;
            case "tab.new": {
              // new tabs start where the space's first terminal is now, as in the Herdr app
              const space = herdr.current.spaces.find((x) => x.id === args.space);
              const first = space?.tabs.flatMap((t) => herdr.current.panes.filter((p) => p.tab === t.id))[0];
              made = await tabNew(hc, args.space, first?.path);
              break;
            }
            case "tab.close": made = await tabClose(hc, args.id); break;
            case "space.rename": made = await spaceRename(hc, args.id, String(args.name ?? "")); break;
            case "tab.rename": made = await tabRename(hc, args.id, String(args.name ?? "")); break;
            case "space.move": made = await spaceMove(hc, args.id, args.to); break;
            case "tab.move": made = await tabMove(hc, args.id, args.to); break;
            case "pane.swap": made = await paneSwap(hc, args.pane, args.target); break;
            // back to Done: herdr.seen is the Herdr app's "looked at this turn" mark (shared with the app)
            case "agent.unread": made = await hc.call("terminal.label", { terminal: String(args.terminal ?? ""), labels: { "herdr.seen": "" } }); break;
            default:
              return Response.json({ error: "unknown command" }, { status: 400 });
          }
          herdr.refreshNow();
          return Response.json({ ok: true, made });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // This server's ssh public key (made on first use): authorize it on a machine before adding it
    "/api/ssh-key": async () => {
      try {
        if (existsSync(`${SSH_RSA}.pub`)) return Response.json({ key: (await Bun.file(`${SSH_RSA}.pub`).text()).trim() });
        // made only in the container (HERDR_WEB_LOCAL=0); a dev run never writes into the person's own ~/.ssh
        if (!existsSync(SSH_KEY)) {
          if (process.env.HERDR_WEB_LOCAL !== "0") return Response.json({ key: null });
          mkdirSync(dirname(SSH_KEY), { recursive: true, mode: 0o700 });
          const p = Bun.spawn(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "herdr-web", "-f", SSH_KEY], { stdout: "ignore", stderr: "pipe" });
          if ((await p.exited) !== 0) throw new Error(await new Response(p.stderr).text());
        }
        return Response.json({ key: (await Bun.file(`${SSH_KEY}.pub`).text()).trim() });
      } catch (e: any) {
        return Response.json({ error: e.message }, { status: 500 });
      }
    },
    // Add a machine to herdr-core (`hc machine add`): body {target, name?}
    "/api/machine-add": {
      POST: async (req) => {
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        let body: { target?: string; name?: string };
        try {
          body = await req.json();
        } catch {
          return Response.json({ error: "bad json" }, { status: 400 });
        }
        const target = body.target?.trim();
        if (!target || target.startsWith("-")) return Response.json({ error: "no target" }, { status: 400 });
        // A first-time host key is accepted (ssh's own accept-new: new keys saved, changed keys still refused),
        // so adding a machine never stops at "Host key verification failed".
        await acceptHostKey(target);
        // `hc machine add --install`: copies this herdr-core there when it has none or an old one (no questions)
        const name = body.name?.trim();
        const p = Bun.spawn([hcBin(), "machine", "add", "--install", "--json", ...(name ? ["--name", name] : []), target], {
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
        const timer = setTimeout(() => p.kill(), 120_000);
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        clearTimeout(timer);
        let j: any = null;
        try {
          j = JSON.parse(out || err);
        } catch {}
        if (code === 0 && !j?.error) return Response.json({ ok: true, machine: j });
        const e = j?.error ?? { message: (err || out).trim() || `exit ${code}` };
        const asks = ["login_needed", "needs_login", "auth_failed"].includes(e.kind) || /password|passphrase|permission denied|login/i.test(e.message ?? "");
        return Response.json({ error: e.message ?? String(e), kind: e.kind, asks }, { status: 500 });
      },
    },
    // Forget a machine (hc machine.rm): its terminals keep running there; adding it again brings its spaces back
    "/api/machine-rm": {
      POST: async (req) => {
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        const { name } = (await req.json().catch(() => ({}))) as { name?: string };
        if (!name) return Response.json({ error: "no machine" }, { status: 400 });
        try {
          await hc.call("machine.rm", { machine: name });
          return Response.json({ ok: true });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Rename a machine (hc machine.rename, this core's name for it): body {name, to}. Ids and addresses carry
    // the name (`<name>/...`), so the sidebar order and space colors move to the new name too.
    "/api/machine-rename": {
      POST: async (req) => {
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        const { name, to: raw } = (await req.json().catch(() => ({}))) as { name?: string; to?: string };
        const to = (raw ?? "").trim();
        if (!name || !to) return Response.json({ error: "no name" }, { status: 400 });
        if (to === name) return Response.json({ ok: true });
        try {
          await hc.call("machine.rename", { machine: name, new_name: to });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
        const st = readSettings();
        const moved = (k: string) => (k.startsWith(`${name}/`) ? `${to}/${k.slice(name.length + 1)}` : k);
        const colors = Object.fromEntries(Object.entries(st.spaceColors ?? {}).map(([k, v]) => [moved(k), v]));
        writeSettings({
          ...st,
          spaceColors: colors,
          ...(st.machineOrder ? { machineOrder: st.machineOrder.map((n) => (n === name ? to : n)) } : {}),
          ...(st.spaceOrder ? { spaceOrder: st.spaceOrder.map(moved) } : {}),
        });
        herdr.refreshNow();
        return Response.json({ ok: true });
      },
    },
    // Machine order in the sidebar (drag a machine row): body {order: [names]}, saved in settings.json
    "/api/machine-order": {
      POST: async (req) => {
        const { order } = (await req.json().catch(() => ({}))) as { order?: unknown };
        if (!Array.isArray(order) || !order.every((n) => typeof n === "string")) return Response.json({ error: "order must be a list of names" }, { status: 400 });
        writeSettings({ ...readSettings(), machineOrder: [...new Set(order as string[])] });
        herdr.refreshNow();
        return Response.json({ ok: true });
      },
    },
    // Space order in the sidebar, across machines (drag a space onto another): body {order: [space ids]}, saved in settings.json
    "/api/space-order": {
      POST: async (req) => {
        const { order } = (await req.json().catch(() => ({}))) as { order?: unknown };
        if (!Array.isArray(order) || !order.every((n) => typeof n === "string")) return Response.json({ error: "order must be a list of space ids" }, { status: 400 });
        writeSettings({ ...readSettings(), spaceOrder: [...new Set(order as string[])] });
        herdr.refreshNow();
        return Response.json({ ok: true });
      },
    },
    // This computer's name in the sidebar and status bar: body {name} ("" = "This computer")
    "/api/local-name": {
      POST: async (req) => {
        const { name } = (await req.json().catch(() => ({}))) as { name?: string };
        writeSettings({ ...readSettings(), localName: (name ?? "").trim().slice(0, 60) || undefined });
        herdr.refreshNow();
        return Response.json({ ok: true });
      },
    },
    // Hosts from ~/.ssh/config, offered when adding a machine
    "/api/ssh-hosts": async () => {
      try {
        const text = await Bun.file(join(homedir(), ".ssh", "config")).text();
        const hosts = [...text.matchAll(/^\s*Host\s+(.+)$/gim)].flatMap((m) => m[1]!.trim().split(/\s+/)).filter((h) => !/[*?!]/.test(h));
        return Response.json([...new Set(hosts)]);
      } catch {
        return Response.json([]);
      }
    },
    // ?t=<terminal>&name=<folder>: a new folder beside the terminal for a dropped folder
    "/api/put-dir": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        const name = safeRel(q.get("name") ?? "")?.split("/")[0];
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!name || !q.get("t")) return Response.json({ error: "bad name or terminal" }, { status: 400 });
        try {
          return Response.json({ path: await makeDir(hc, q.get("t") ?? "", name) });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Files panel Upload: ?m=<machine, empty = this computer>&dir=<absolute folder>&name=<file>, body = the bytes
    // (or the first 25 MB piece of a big file). Never overwrites: name-2.ext on a clash.
    "/api/upload": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        const dir = q.get("dir") ?? "";
        const name = q.get("name")?.split("/").pop() ?? "";
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!dir.startsWith("/") || !name || name === "." || name === ".." || name.includes("\0")) return Response.json({ error: "bad folder or name" }, { status: 400 });
        try {
          return Response.json({ path: await putInFolder(hc, q.get("m") || null, dir, name, new Uint8Array(await req.arrayBuffer())) });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // The next 25 MB piece of a file over 100 MB: ?m=&path=<path the first piece returned>&at=<its offset>
    "/api/append": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        const path = q.get("path") ?? "";
        const at = Number(q.get("at"));
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!path.startsWith("/") || !Number.isSafeInteger(at) || at <= 0) return Response.json({ error: "bad path or offset" }, { status: 400 });
        try {
          await appendAt(hc, q.get("m") || null, path, at, new Uint8Array(await req.arrayBuffer()));
          return Response.json({ path });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Program icons (copied from the Herdr app, with their licenses) and the logo
    "/herdr/icons/:name": (req) => {
      const name = req.params.name;
      if (!/^[\w.-]+\.svg$/.test(name)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(join(WEB, "herdr-icons", name)), { headers: { "content-type": "image/svg+xml" } });
    },
    // File viewer: ?m=<machine, empty = this computer>&path=<absolute folder>
    "/api/ls": async (req) => {
      const q = new URL(req.url).searchParams;
      const hc = herdr.connection;
      if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
      try {
        return Response.json(await list(hc, q.get("m") || null, q.get("path") || "/"));
      } catch (e: any) {
        return Response.json({ error: e.message }, { status: 500 });
      }
    },
    // ?m=&path=<absolute file>[&download=1]: the file itself, inline or as a download, any size
    "/api/file": async (req) => {
      const q = new URL(req.url).searchParams;
      const hc = herdr.connection;
      if (!hc) return new Response("herdr-core not connected", { status: 503 });
      try {
        return await fileResponse(hc, q.get("m") || null, q.get("path") ?? "", q.has("download"));
      } catch (e: any) {
        return new Response(e.message, { status: 404 });
      }
    },
    // Files panel right-click > Delete: ?m=&path=<absolute file or folder> (folders with everything in them)
    "/api/rm": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        const path = q.get("path") ?? "";
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!path.startsWith("/") || path === "/") return Response.json({ error: "bad path" }, { status: 400 });
        try {
          await removePath(hc, q.get("m") || null, path);
          return Response.json({ ok: true });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Files panel right-click a folder > Download. POST ?m=&path=<folder> starts the zip: {zip};
    // GET ?m=&zip=<zip> = {done} / {error} / {bytes}; then the browser downloads it with /api/file
    "/api/zip": {
      POST: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        const path = q.get("path") ?? "";
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        if (!path.startsWith("/") || path === "/") return Response.json({ error: "bad path" }, { status: 400 });
        try {
          return Response.json({ zip: await zipStart(hc, q.get("m") || null, path) });
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
      GET: async (req) => {
        const q = new URL(req.url).searchParams;
        const hc = herdr.connection;
        if (!hc) return Response.json({ error: "herdr-core not connected" }, { status: 503 });
        try {
          return Response.json(await zipState(hc, q.get("m") || null, q.get("zip") ?? ""));
        } catch (e: any) {
          return Response.json({ error: e.message }, { status: 500 });
        }
      },
    },
    // Install to the home screen: manifest, service worker, icons
    "/manifest.webmanifest": () =>
      new Response(
        JSON.stringify({
          name: NAME,
          short_name: NAME,
          description: "Your herdr-core spaces, agents and terminals in the browser (unofficial)",
          start_url: "/",
          scope: "/",
          display: "standalone",
          background_color: "#101114",
          theme_color: "#101114",
          icons: [
            { src: "/icons/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
            { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
            { src: "/icons/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
            { src: "/icons/herdr.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          ],
        }),
        { headers: { "content-type": "application/manifest+json" } },
      ),
    "/sw.js": () => new Response(Bun.file(join(WEB, "sw.js")), { headers: { "content-type": "text/javascript", "cache-control": "no-cache" } }),
    "/icons/herdr.svg": () => new Response(Bun.file(join(WEB, "icons", "herdr.svg")), { headers: { "content-type": "image/svg+xml" } }),
    "/icons/:name": (req) => {
      const name = req.params.name;
      if (!["icon-192.png", "icon-512.png", "apple-touch-icon.png"].includes(name)) return new Response("not found", { status: 404 });
      return new Response(Bun.file(join(WEB, "icons", name)), { headers: { "content-type": "image/png" } });
    },
    // The Herdr app's alert sounds (bundled in the app; extracted into web/sounds)
    "/sounds/:name": (req) => {
      const name = req.params.name;
      if (name !== "done.mp3" && name !== "blocked.mp3") return new Response("not found", { status: 404 });
      return new Response(Bun.file(join(WEB, "sounds", name)), { headers: { "content-type": "audio/mpeg" } });
    },
    "/herdr/logo.png": () => new Response(Bun.file(join(WEB, "icons", "herdr.png")), { headers: { "content-type": "image/png" } }),
  }, ["/", "/api/health", "/api/login", "/api/logout", "/api/me", "/manifest.webmanifest", "/sw.js", "/icons/herdr.svg", "/icons/:name", "/herdr/logo.png"]),
  fetch(req, srv) {
    const url = new URL(req.url);
    if (!signedIn(req)) return Response.json({ error: "sign in" }, { status: 401 });
    // /ws: the world, pushed on every change
    if (url.pathname === "/ws" && srv.upgrade(req, { data: { kind: "world" } })) return;
    // /hc: a raw byte pipe to `herdr-core connect` for the browser's core session (chat mode)
    if (url.pathname === "/hc" && srv.upgrade(req, { data: { kind: "hc" } })) return;
    // /term?t=server-1/t4&cols=120&rows=40&h=500: one live terminal (h = history lines to replay)
    if (url.pathname === "/term") {
      const terminal = url.searchParams.get("t") ?? "";
      const cols = Number(url.searchParams.get("cols")) || 80;
      const rows = Number(url.searchParams.get("rows")) || 24;
      const history = url.searchParams.has("h") ? Number(url.searchParams.get("h")) || 0 : undefined;
      const color = (k: string) => (/^#[0-9a-f]{6}$/i.test(url.searchParams.get(k) ?? "") ? url.searchParams.get(k)! : undefined);
      if (terminal && srv.upgrade(req, { data: { kind: "term", terminal, cols, rows, history, fg: color("fg"), bg: color("bg") } })) return;
    }
    return new Response("not found", { status: 404 });
  },
  websocket: {
    data: {} as WsData,
    // /hc carries terminal.put (8 MB, base64 in JSON) in one message
    maxPayloadLength: 32 * 1024 * 1024,
    open(ws) {
      if (ws.data.kind === "term") return termOpen(ws as any, herdr);
      if (ws.data.kind === "hc") return hcOpen(ws as any);
      worldSockets.add(ws as any);
      ws.subscribe("world");
      ws.send(JSON.stringify({ type: "world", world: herdr.current }));
    },
    message(ws, msg) {
      if (ws.data.kind === "term") return termMessage(ws as any, msg);
      if (ws.data.kind === "hc") return hcMessage(ws as any, msg);
      // {looking: "<pane>" | null}: what this tab shows while visible and focused
      try {
        const m = JSON.parse(String(msg));
        if ("looking" in m) ws.data.looking = typeof m.looking === "string" ? m.looking : null;
      } catch {}
    },
    close(ws) {
      if (ws.data.kind === "term") termClose(ws as any);
      else if (ws.data.kind === "hc") hcClose(ws as any);
      else worldSockets.delete(ws as any);
    },
    drain(ws) {
      if (ws.data.kind === "hc") hcDrain(ws as any);
    },
  },
});

// Only real changes go out (the slow refresh timer mostly finds none).
let last = "";
const pushAlerts = watchAgents(
  (address) => [...worldSockets].some((ws) => ws.data.looking === address),
  nativeOn()
    ? {
        alert: (p, a) => {
          const hc = herdr.connection;
          if (hc) pushNative(hc, { title: p.title, body: p.body, kind: a.status === "blocked" ? "blocked" : "done", address: a.address }).catch((e) => console.error(`apns: ${e.message}`));
        },
        clear: (address) => {
          const hc = herdr.connection;
          if (hc) pushNative(hc, { title: "", body: "", kind: "clear", address }).catch((e) => console.error(`apns: ${e.message}`));
        },
      }
    : undefined,
);
herdr.onChange((world) => {
  pushAlerts(world);
  const msg = JSON.stringify({ type: "world", world });
  if (msg === last) return;
  last = msg;
  server.publish("world", msg);
});

console.log(`${NAME} on http://${server.hostname}:${server.port}`);
