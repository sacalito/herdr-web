// Copied verbatim from herdr-app src/core/update-push.ts at 5772389 (herdr-web: minimal edits marked `// herdr-web:`).
// "Sac Herd update ready" pushes: while notifications are on, the phone's push token is registered with the update
// server (herdr-web: its hostname left out, public repo), which pushes when an OTA update is
// published for this channel + platform + runtime. src/ui/update-push.ts does the requests; the rules are here
// (no React Native, so tools/core tests run them).
//
// A tap on one only opens the app (the update banner takes it from there): it is never an agent alert
// (push-answer.ts readAnswer, push-clear.ts readClear and overNow all leave kind "ota" alone).

/** The push data kind the update server sends: `{kind: "ota", updateId}`. */
export const OTA_KIND = "ota";

export const isUpdatePush = (data: unknown) => !!data && typeof data === "object" && (data as { kind?: unknown }).kind === OTA_KIND;

/** What the server knows about this phone (and what was last sent to it, saved on the phone). */
export type UpdateDevice = { token: string; platform: "ios" | "android"; runtimeVersion: string; channel: string };
export type SavedUpdateDevice = UpdateDevice & { at: number };

/** Sent again this often even when nothing changed: the server drops a phone not heard from in 60 days. */
export const REFRESH_MS = 7 * 24 * 3600_000;

const same = (a: UpdateDevice, b: UpdateDevice) => a.token === b.token && a.platform === b.platform && a.runtimeVersion === b.runtimeVersion && a.channel === b.channel;

/** What to do now. `want` = this phone as it should be registered (null = notifications off / no token).
 *  register: new or changed token / runtime / channel, or the last one is old. unregister: off, or the token
 *  changed (the old one goes first; the next call registers the new one). */
export function updatePushStep(saved: SavedUpdateDevice | null, want: UpdateDevice | null, now = Date.now()): "register" | "unregister" | null {
  if (!want) return saved ? "unregister" : null;
  if (saved && (saved.token !== want.token || saved.platform !== want.platform)) return "unregister";
  if (!saved || !same(saved, want) || !(now - saved.at < REFRESH_MS)) return "register";
  return null;
}

/** The saved record, read back from its JSON (anything else = nothing saved). */
export function readSavedUpdateDevice(text: string | null): SavedUpdateDevice | null {
  if (!text) return null;
  try {
    const v = JSON.parse(text) as Partial<SavedUpdateDevice>;
    if (typeof v.token !== "string" || !v.token || (v.platform !== "ios" && v.platform !== "android")) return null;
    return { token: v.token, platform: v.platform, runtimeVersion: String(v.runtimeVersion ?? ""), channel: String(v.channel ?? ""), at: Number(v.at) || 0 };
  } catch {
    return null;
  }
}

/** Done with this request for good: sent, or refused in a way a retry will not fix. 429 / 5xx / offline = try later. */
export const settled = (status: number) => (status >= 200 && status < 300) || (status >= 400 && status < 500 && status !== 429);
