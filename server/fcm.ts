// Native push for Android phones: FCM HTTP v1, called by apns.ts pushNative() for devices with platform "android".
// Auth: the Firebase service account's key signs an RS256 JWT, traded at Google's token endpoint for an OAuth2
// access token (scope firebase.messaging), kept until 5 min before it expires (~55 min).
// Off unless .env has HERDR_WEB_FCM_SERVICE_ACCOUNT_FILE (README.md, Native push).
//
// A data-only message (no `notification` block): expo-notifications then builds the notification itself, also
// with the app closed, so it gets the category's buttons (Approve / Deny / Reply) and the app's "agents" channel.
// With a `notification` block Android would show it on its own, without buttons, while the app is in the background.
// Keys expo-notifications reads (NotificationData.kt): title, message, categoryId, channelId, threadIdentifier,
// body (a JSON string: handed to the app as the notification's `data`, like `body` in the APNs payload).
//
// Test from a shell: bun server/fcm.ts --test <device token>
import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { type NativeAlert, type NativeResult, pushData } from "./apns.ts";

const SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const TTL = "3600s";
/** the channel the app makes on Android (herdr-app src/ui/push.tsx CHANNEL) */
const CHANNEL = "agents";
const CATEGORY = { blocked: "agentPrompt", done: "agentDone" } as const;
const REQUEST_MS = 15_000;

type Config = { key: KeyObject; email: string; project: string; tokenUri: string };

function readConfig(): Config | null {
  const file = process.env.HERDR_WEB_FCM_SERVICE_ACCOUNT_FILE;
  if (!file) return null;
  try {
    const sa = JSON.parse(readFileSync(file, "utf8"));
    if (!sa.private_key || !sa.client_email || !sa.project_id) throw new Error("not a service account key (private_key, client_email, project_id)");
    return { key: createPrivateKey(sa.private_key), email: sa.client_email, project: sa.project_id, tokenUri: sa.token_uri || "https://oauth2.googleapis.com/token" };
  } catch (e: any) {
    console.error(`fcm: off, service account file: ${e.message}`);
    return null;
  }
}

const config = readConfig();
export const fcmOn = () => !!config;

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The RS256 JWT traded for an access token (Google's service-account flow). */
export function grantJwt(key: KeyObject, email: string, aud: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = b64url(JSON.stringify({ iss: email, scope: SCOPE, aud, iat, exp: iat + 3600 }));
  return `${head}.${claims}.${b64url(sign("sha256", Buffer.from(`${head}.${claims}`), key))}`;
}

let access: { token: string; until: number } | null = null;
let fetching: Promise<string> | null = null;

async function accessToken(c: Config): Promise<string> {
  if (access && Date.now() < access.until) return access.token;
  fetching ??= (async () => {
    try {
      const r = await fetch(c.tokenUri, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: grantJwt(c.key, c.email, c.tokenUri) }),
        signal: AbortSignal.timeout(REQUEST_MS),
      });
      const j: any = await r.json().catch(() => ({}));
      if (!r.ok || !j.access_token) throw new Error(`token: ${r.status} ${j.error ?? ""} ${j.error_description ?? ""}`.trim());
      access = { token: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 - 5 * 60_000 };
      return access.token;
    } finally {
      fetching = null;
    }
  })();
  return fetching;
}

/** The FCM v1 message: data only, values all strings. */
export function fcmMessage(token: string, a: NativeAlert) {
  // clear: no title / message = expo-notifications shows nothing and only runs the app's background task
  if (a.kind === "clear")
    return { message: { token, data: { body: JSON.stringify(pushData(a)) }, android: { priority: "NORMAL", ttl: TTL, ...(a.address ? { collapse_key: a.address.slice(0, 100) } : {}) } } };
  const data: Record<string, string> = {
    title: a.title,
    message: a.body,
    channelId: CHANNEL,
    body: JSON.stringify(pushData(a)),
    ...(a.kind === "blocked" || a.kind === "done" ? { categoryId: CATEGORY[a.kind] } : {}),
    ...(a.address ? { threadIdentifier: a.address } : {}),
  };
  return {
    message: {
      token,
      data,
      android: { priority: "HIGH", ttl: TTL, ...(a.address ? { collapse_key: a.address.slice(0, 100) } : {}) },
    },
  };
}

/** One push to one Android device token. `gone` = FCM says the token is dead (remove it). */
export async function sendFcm(token: string, a: NativeAlert, c: Config | null = config): Promise<NativeResult> {
  if (!c) return { status: 0, reason: "FCM is not configured" };
  try {
    const r = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(c.project)}/messages:send`, {
      method: "POST",
      headers: { authorization: `Bearer ${await accessToken(c)}`, "content-type": "application/json" },
      body: JSON.stringify(fcmMessage(token, a)),
      signal: AbortSignal.timeout(REQUEST_MS),
    });
    if (r.ok) return { status: r.status };
    if (r.status === 401) access = null;
    const e: any = ((await r.json().catch(() => ({}))) as any).error ?? {};
    const code: string | undefined = e.details?.find((d: any) => d?.errorCode)?.errorCode ?? e.status;
    const message = String(e.message ?? "");
    // UNREGISTERED = the app was removed / the token expired; INVALID_ARGUMENT only counts when it is about the token
    const gone = code === "UNREGISTERED" || (code === "INVALID_ARGUMENT" && /registration token/i.test(message));
    return { status: r.status, reason: `${code ?? ""}${message ? ` ${message}` : ""}`.trim(), gone };
  } catch (e: any) {
    return { status: 0, reason: e.message };
  }
}

// CLI: bun server/fcm.ts --test <device token>  (same .env as the server)
if (import.meta.main) {
  const i = process.argv.indexOf("--test");
  const token = i > 0 ? process.argv[i + 1] : undefined;
  if (!token) {
    console.error("usage: bun server/fcm.ts --test <device token>");
    process.exit(2);
  }
  if (!config) {
    console.error("FCM is off: set HERDR_WEB_FCM_SERVICE_ACCOUNT_FILE");
    process.exit(2);
  }
  const r = await sendFcm(token, { title: "herdr-web", body: "Test notification: native push works.", kind: "test" });
  console.log(`fcm ${config.project}: ${r.status}${r.reason ? ` ${r.reason}` : ""}`);
  process.exit(r.status === 200 ? 0 : 1);
}
