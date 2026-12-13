import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { Login } from "./components/Login.tsx";
import { apply, setDefault } from "./theme.ts";
import { setName } from "./name.ts";
import { startCoreSession } from "./chat/session.ts";
import { Overlays } from "./chat/overlay.tsx";

apply();

// Links to files the server serves (not bundled): tab icon, home-screen manifest and icon.
for (const [rel, href] of [
  ["icon", "/herdr/logo.png"],
  ["manifest", "/manifest.webmanifest"],
  ["apple-touch-icon", "/icons/apple-touch-icon.png"],
]) {
  const l = document.createElement("link");
  l.rel = rel!;
  l.href = href!;
  // Chrome fetches the manifest without cookies unless told: behind Cloudflare Access that is a login redirect = no Install
  if (rel === "manifest") l.crossOrigin = "use-credentials";
  document.head.append(l);
}
// the service worker makes it installable to the home screen
navigator.serviceWorker?.register("/sw.js").catch(() => {});

// signed in -> the app; otherwise the login screen
fetch("/api/me").then(
  async (r) => {
    const me = (await r.json().catch(() => ({}))) as { theme?: string; name?: string };
    setDefault(me.theme);
    setName(me.name);
    if (r.status === 401) return createRoot(document.getElementById("root")!).render(<Login />);
    signedIn();
  },
  () => signedIn(),
);

/** The app, its chat-mode core session (web/chat/session.ts: one per tab, preloads every agent's chat) and overlays. */
function signedIn() {
  void startCoreSession().catch((e) => console.error("core session:", e));
  createRoot(document.getElementById("root")!).render(
    <>
      <App />
      <Overlays />
    </>,
  );
}
