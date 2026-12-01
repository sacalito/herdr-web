// Native push for the phone app: "Needs you" / "Done" reach a phone whose app is closed.
// The phone writes its push token into the `sacherd-push` document on this server's own herdr-core
// ({devices: {<token>: {platform, name, updatedAt}}}); push.ts's agent watcher calls pushNative() on every
// Needs you / Done, and this sends to every iOS device in it over APNs (HTTP/2, token auth: ES256 JWT) and to
// every Android one over FCM (server/fcm.ts).
// APNs is off unless .env has HERDR_WEB_APNS_KEY_FILE, _KEY_ID, _TEAM_ID and _TOPIC (README.md, Native push).
//
// Test from a shell: bun server/apns.ts --test <device token>
import { createHash, createPrivateKey, type KeyObject, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { type ClientHttp2Session, connect } from "node:http2";
import type { HcConnection } from "./hc/connection.ts";
import { fcmOn, sendFcm } from "./fcm.ts";

export const PUSH_DOC = "sacherd-push";
/** Same as Web Push's TTL: an alert older than this is stale news. */
const TTL = 3600;
/** Apple refuses a token older than 1 h and asks not to make one more often than every 20 min. */
const JWT_MS = 50 * 60_000;
const REQUEST_MS = 15_000;

type Config = { key: KeyObject; keyId: string; teamId: string; topic: string; host: string };

function readConfig(): Config | null {
  const e = process.env;
  const want = ["HERDR_WEB_APNS_KEY_FILE", "HERDR_WEB_APNS_KEY_ID", "HERDR_WEB_APNS_TEAM_ID", "HERDR_WEB_APNS_TOPIC"];
  const missing = want.filter((k) => !e[k]);
  if (missing.length === want.length) return null;
  if (missing.length) {
    console.error(`apns: off, missing ${missing.join(", ")}`);
    return null;
  }
  try {
    return {
      key: createPrivateKey(readFileSync(e.HERDR_WEB_APNS_KEY_FILE!, "utf8")),
      keyId: e.HERDR_WEB_APNS_KEY_ID!,
      teamId: e.HERDR_WEB_APNS_TEAM_ID!,
      topic: e.HERDR_WEB_APNS_TOPIC!,
      host: e.HERDR_WEB_APNS_ENV === "sandbox" ? "https://api.sandbox.push.apple.com" : "https://api.push.apple.com",
    };
  } catch (err: any) {
    console.error(`apns: off, key file: ${err.message}`);
    return null;
  }
}

const config = readConfig();
export const nativeOn = () => !!config || fcmOn();

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** ES256 JWT for APNs token auth: header {alg, kid}, claims {iss: team id, iat}. */
export function makeJwt(key: KeyObject, keyId: string, teamId: string, now = Date.now()): string {
  const head = b64url(JSON.stringify({ alg: "ES256", kid: keyId }));
  const claims = b64url(JSON.stringify({ iss: teamId, iat: Math.floor(now / 1000) }));
  const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `${head}.${claims}.${b64url(sig)}`;
}

let jwt: { token: string; at: number } | null = null;
function bearer(c: Config) {
  if (!jwt || Date.now() - jwt.at > JWT_MS) jwt = { token: makeJwt(c.key, c.keyId, c.teamId), at: Date.now() };
  return jwt.token;
}

// One HTTP/2 connection, kept open (Apple's advice), made again when it closes or fails.
let session: ClientHttp2Session | null = null;
function h2(c: Config) {
  if (session && !session.closed && !session.destroyed) return session;
  const s = connect(c.host);
  s.on("error", (e) => console.error(`apns: ${e.message}`));
  s.on("close", () => session === s && (session = null));
  s.on("goaway", () => session === s && (session = null));
  session = s;
  return s;
}

/** Ends the HTTP/2 connection (the CLI, so the process can exit). */
export const closeApns = () => session?.close();

export type NativeAlert = {
  title: string;
  body: string;
  /** clear = a silent push: the agent left Needs you / Done (answered, /clear, looked at elsewhere), so the phone
   *  takes that agent's notifications away (herdr-app src/ui/push-clear.ts). No title or body. */
  kind: "blocked" | "done" | "test" | "clear";
  address?: string;
  /** this hub's herdr-core id (hello `core.id`): the app acts only on the host whose core it is */
  hub?: string;
  /** the terminal's `turn` (terminal.list) when this was sent: the app's buttons act only while it is the same */
  turn?: number;
  /** the terminal's `status_ms` when this was sent (the same Needs you, not a later one in the same turn) */
  since?: number;
};
/** gone = the push service says this token is dead: it is taken off the push document. */
export type NativeResult = { status: number; reason?: string; gone?: boolean };

/** The app's notification categories (herdr-app targets/notifications.ts). */
const CATEGORY = { blocked: "agentPrompt", done: "agentDone" } as const;

/** The app's data (APNs `body`, FCM `body` JSON). hub/turn/since are extra: an older app ignores them. */
export function pushData(a: NativeAlert) {
  return {
    kind: a.kind,
    ...(a.address ? { address: a.address } : {}),
    ...(a.hub ? { hub: a.hub } : {}),
    ...(typeof a.turn === "number" ? { turn: a.turn } : {}),
    ...(typeof a.since === "number" ? { since: a.since } : {}),
  };
}

/** The APNs body. Custom data goes under `body`: that is what expo-notifications hands the app as `data`. */
export function apnsPayload(a: NativeAlert): { aps: Record<string, unknown>; body: ReturnType<typeof pushData> } {
  // background push: wakes the app (if iOS allows: a few an hour, never after a swipe-away), shows nothing
  if (a.kind === "clear") return { aps: { "content-available": 1 }, body: pushData(a) };
  return {
    aps: {
      alert: { title: a.title, body: a.body },
      sound: "default",
      ...(a.kind === "blocked" || a.kind === "done" ? { category: CATEGORY[a.kind] } : {}),
      ...(a.address ? { "thread-id": a.address } : {}),
    },
    body: pushData(a),
  };
}

/** apns-collapse-id is at most 64 bytes. */
const collapseId = (address: string) => (Buffer.byteLength(address) <= 64 ? address : createHash("sha256").update(address).digest("hex").slice(0, 64));

/** One push to one iOS device token. */
export function sendApns(token: string, a: NativeAlert, c: Config | null = config): Promise<NativeResult> {
  if (!c) return Promise.resolve({ status: 0, reason: "APNs is not configured" });
  if (!/^[0-9a-fA-F]{16,200}$/.test(token)) return Promise.resolve({ status: 400, reason: "BadDeviceToken", gone: true });
  return new Promise((resolve) => {
    let req: ReturnType<ClientHttp2Session["request"]>;
    try {
      req = h2(c).request({
        ":method": "POST",
        ":path": `/3/device/${token}`,
        authorization: `bearer ${bearer(c)}`,
        "apns-topic": c.topic,
        // Apple: a background push must be priority 5
        "apns-push-type": a.kind === "clear" ? "background" : "alert",
        "apns-priority": a.kind === "clear" ? "5" : "10",
        "apns-expiration": String(Math.floor(Date.now() / 1000) + TTL),
        // same collapse id for the clear: a phone that was offline gets only the latest (the clear, not the stale alert)
        ...(a.address ? { "apns-collapse-id": collapseId(a.address) } : {}),
        "content-type": "application/json",
      });
    } catch (e: any) {
      return resolve({ status: 0, reason: e.message });
    }
    let status = 0;
    let text = "";
    const timer = setTimeout(() => req.close(), REQUEST_MS);
    req.setEncoding("utf8");
    req.on("response", (h) => (status = Number(h[":status"])));
    req.on("data", (d: string) => (text += d));
    req.on("error", (e) => {
      clearTimeout(timer);
      resolve({ status: 0, reason: e.message });
    });
    req.on("close", () => {
      clearTimeout(timer);
      let reason: string | undefined;
      try {
        reason = text ? JSON.parse(text).reason : undefined;
      } catch {
        reason = text.slice(0, 200);
      }
      const gone = status === 410 || (status === 400 && reason === "BadDeviceToken");
      resolve({ status, ...(reason || !status ? { reason: reason ?? "no answer" } : {}), ...(gone ? { gone } : {}) });
    });
    req.end(JSON.stringify(apnsPayload(a)));
  });
}

type Device = { platform?: string; name?: string; updatedAt?: number };

async function readDevices(hc: HcConnection, doc: string): Promise<Record<string, Device>> {
  const got = await hc.call<{ value: { devices?: Record<string, Device> } | null }>("doc.get", { name: doc });
  const d = got.value?.devices;
  return d && typeof d === "object" ? d : {};
}

/** Takes tokens Apple / FCM say are dead out of the document: compare-and-set, unknown fields kept. */
async function removeDevices(hc: HcConnection, tokens: string[], doc: string) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const got = await hc.call<{ value: any; version: number }>("doc.get", { name: doc });
    const value = got.value && typeof got.value === "object" && !Array.isArray(got.value) ? { ...got.value } : {};
    const devices = value.devices && typeof value.devices === "object" ? { ...value.devices } : {};
    const there = tokens.filter((t) => t in devices);
    if (!there.length) return;
    for (const t of there) delete devices[t];
    value.devices = devices;
    try {
      await hc.call("doc.set", { name: doc, value, version: got.version });
      return;
    } catch (e) {
      const now = await hc.call<{ version: number }>("doc.get", { name: doc }).catch(() => null);
      if (!now || now.version === got.version) throw e;
    }
  }
}

type Listed = { address: string; turn?: number; status_ms?: number | null };

/** Adds what ties a push to one question on one hub: this core's id and the terminal's turn + status time, read
 *  now (terminal.list). Anything it cannot read is left out: the app's buttons then only open the agent. */
export async function withHub(hc: Pick<HcConnection, "ready" | "call">, a: NativeAlert): Promise<NativeAlert> {
  const out = { ...a };
  try {
    out.hub ??= (await hc.ready).core?.id || undefined;
  } catch {}
  if (a.address && (a.kind === "blocked" || a.kind === "done") && (out.turn === undefined || out.since === undefined)) {
    try {
      const t = (await hc.call<{ terminals: Listed[] }>("terminal.list", {})).terminals?.find((x) => x.address === a.address);
      if (typeof t?.turn === "number") out.turn ??= t.turn;
      if (typeof t?.status_ms === "number") out.since ??= t.status_ms;
    } catch {}
  }
  return out;
}

/** Sends to every phone in the push document. Returns one line per device (for the test endpoint). */
export async function pushNative(hc: HcConnection, alert: NativeAlert, doc = PUSH_DOC) {
  if (!nativeOn()) return [];
  const devices = await readDevices(hc, doc);
  if (!Object.keys(devices).length) return [];
  const a = await withHub(hc, alert);
  // a platform whose push is not configured is skipped
  const on = (p?: string) => (p === "ios" && !!config) || (p === "android" && fcmOn());
  const results = await Promise.all(
    Object.entries(devices)
      .filter(([, d]) => on(d?.platform))
      .map(async ([token, d]) => {
        const r = d.platform === "ios" ? await sendApns(token, a) : await sendFcm(token, a);
        return { token, name: d.name ?? "", platform: d.platform!, ...r };
      }),
  );
  const dead = results.filter((r) => r.gone).map((r) => r.token);
  for (const r of results) {
    if (r.status !== 200) console.error(`${r.platform === "ios" ? "apns" : "fcm"} ${r.name || r.token.slice(0, 8)}: ${r.status} ${r.reason ?? ""}${r.gone ? " (removed)" : ""}`);
  }
  if (dead.length) await removeDevices(hc, dead, doc).catch((e) => console.error(`push: removing dead tokens: ${e.message}`));
  return results.map(({ token, gone, ...r }) => ({ ...r, token: token.slice(0, 8) + "…", removed: !!gone }));
}

// CLI: bun server/apns.ts --test <device token>  (same .env as the server)
if (import.meta.main) {
  const i = process.argv.indexOf("--test");
  const token = i > 0 ? process.argv[i + 1] : undefined;
  if (!token) {
    console.error("usage: bun server/apns.ts --test <device token>");
    process.exit(2);
  }
  if (!config) {
    console.error("APNs is off: set HERDR_WEB_APNS_KEY_FILE, _KEY_ID, _TEAM_ID, _TOPIC (and _ENV=sandbox for a development build)");
    process.exit(2);
  }
  const r = await sendApns(token, { title: "herdr-web", body: "Test notification: native push works.", kind: "test" });
  console.log(`${config.host}: ${r.status}${r.reason ? ` ${r.reason}` : ""}`);
  closeApns();
  process.exit(r.status === 200 ? 0 : 1);
}
