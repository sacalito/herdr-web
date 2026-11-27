// Login: one user, from the environment (.env): HERDR_WEB_USER and HERDR_WEB_PASSWORD_HASH (argon2id, Bun.password).
// A signed cookie keeps the browser signed in for 30 days. Its key comes from the hash, so a new password signs
// every browser out. So does a new HERDR_WEB_NAME.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** The name this server shows (.env HERDR_WEB_NAME): page title, logo text, messages. Also part of the cookie key. */
export const NAME = process.env.HERDR_WEB_NAME || "herdr-web";

const COOKIE = "herdr_session";
const DAYS = 30;

const USER = process.env.HERDR_WEB_USER ?? "";
// .env lines escape `$` as `\$` (Bun's .env expands `$`; Compose keeps the `\` inside single quotes): undo it
const HASH = (process.env.HERDR_WEB_PASSWORD_HASH ?? "").replace(/\\\$/g, "$");
if (!USER || !HASH.startsWith("$argon2")) {
  console.error("herdr-web: set HERDR_WEB_USER and HERDR_WEB_PASSWORD_HASH (see README.md, Login)");
  process.exit(1);
}
const KEY = createHash("sha256").update(`${NAME}\n${USER}\n${HASH}`).digest();

const sign = (exp: number) => createHmac("sha256", KEY).update(`${USER}.${exp}`).digest("base64url");

function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export function signedIn(req: Request): boolean {
  const [exp, sig] = (cookie(req, COOKIE) ?? "").split(".");
  if (!exp || !sig || !(Number(exp) > Date.now())) return false;
  const want = Buffer.from(sign(Number(exp)));
  const got = Buffer.from(sig);
  return got.length === want.length && timingSafeEqual(got, want);
}

// Secure on https (Cloudflare sets x-forwarded-proto); plain http on the LAN still works
const secure = (req: Request) => (req.headers.get("x-forwarded-proto") ?? new URL(req.url).protocol.replace(":", "")) === "https";

const setCookie = (req: Request, value: string, maxAge: number) =>
  `${COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure(req) ? "; Secure" : ""}`;

/** POST {user, password}: sets the session cookie. A wrong one answers after 1 s (slows guessing). */
export async function login(req: Request): Promise<Response> {
  const { user, password } = (await req.json().catch(() => ({}))) as { user?: string; password?: string };
  const ok = user === USER && typeof password === "string" && (await Bun.password.verify(password, HASH).catch(() => false));
  if (!ok) {
    await Bun.sleep(1000);
    return Response.json({ error: "Wrong user or password" }, { status: 401 });
  }
  const exp = Date.now() + DAYS * 86400_000;
  return Response.json({ ok: true }, { headers: { "set-cookie": setCookie(req, `${exp}.${sign(exp)}`, DAYS * 86400) } });
}

export const logout = (req: Request) => Response.json({ ok: true }, { headers: { "set-cookie": setCookie(req, "", 0) } });

/** POST {password}: the .env line for that password (signed in only). */
export async function hashLine(req: Request): Promise<Response> {
  const { password } = (await req.json().catch(() => ({}))) as { password?: string };
  if (!password) return Response.json({ error: "no password" }, { status: 400 });
  const hash = await Bun.password.hash(password);
  return Response.json({ line: `HERDR_WEB_PASSWORD_HASH='${hash.replace(/\$/g, "\\$")}'` });
}

const denied = () => Response.json({ error: "sign in" }, { status: 401 });

/** Every route needs the session except `open` ones. Wraps handlers and per-method handlers; any other value must be open.
 *  `protector<WsData>()` returns it typed for that server's WebSocket data. */
export const protector = <W>() => <R extends string>(routes: Bun.Serve.Routes<W, R>, open: NoInfer<R>[]): Bun.Serve.Routes<W, R> => {
  const wrap = (h: (...a: any[]) => any) => (req: Request, srv: unknown) => (signedIn(req) ? h(req, srv) : denied());
  const out: Record<string, unknown> = {};
  for (const [path, h] of Object.entries<unknown>(routes)) {
    if ((open as string[]).includes(path)) out[path] = h;
    else if (typeof h === "function") out[path] = wrap(h as any);
    else if (h && typeof h === "object" && Object.values(h).every((f) => typeof f === "function"))
      out[path] = Object.fromEntries(Object.entries(h).map(([m, f]) => [m, wrap(f)]));
    else throw new Error(`protect: route ${path} is neither a handler nor open`);
  }
  return out as Bun.Serve.Routes<W, R>;
};
