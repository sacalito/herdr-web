import { useState } from "react";
import { NAME } from "../name.ts";

/** Sign in (one user, set in the server's .env). Success reloads the page into the app. */
export function Login() {
  const [user, setUser] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const r = await fetch("/api/login", { method: "POST", body: JSON.stringify({ user, password }) });
      if (r.ok) return location.reload();
      setError((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    } catch (err: any) {
      setError(err.message);
    }
    setBusy(false);
  };
  return (
    <div className="login">
      <form className="dialog login-box" onSubmit={submit}>
        <div className="login-brand">
          <img src="/herdr/logo.png" alt="" draggable={false} />
          {NAME}
        </div>
        <label className="field">
          <span>user</span>
          <input autoFocus autoComplete="username" autoCapitalize="none" value={user} onChange={(e) => setUser(e.target.value)} />
        </label>
        <label className="field">
          <span>password</span>
          <input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        {error && <div className="dialog-error">{error}</div>}
        <button className="btn solid login-btn" disabled={busy || !user || !password}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </div>
  );
}
