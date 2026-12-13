// herdr-web stand-in for herdr-app src/ui/storage.ts (getJson / setJson / removeItem only): small JSON values in
// localStorage, every key under `herdr-web.chat.` (a "sacherd." prefix from ported code becomes that).
// Async like the app's, so ported callers stay the same.
export const PREFIX = "herdr-web.chat.";

const real = (key: string) => PREFIX + key.replace(/^sacherd\./, "");

export function getJsonNow<T>(key: string, fallback: T): T {
  try {
    const raw = globalThis.localStorage?.getItem(real(key));
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function setJsonNow(key: string, value: unknown): void {
  try {
    globalThis.localStorage?.setItem(real(key), JSON.stringify(value));
  } catch {}
}

export async function getJson<T>(key: string, fallback: T): Promise<T> {
  return getJsonNow(key, fallback);
}

export async function setJson(key: string, value: unknown): Promise<void> {
  setJsonNow(key, value);
}

export async function removeItem(key: string): Promise<void> {
  try {
    globalThis.localStorage?.removeItem(real(key));
  } catch {}
}
