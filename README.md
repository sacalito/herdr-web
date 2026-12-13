# herdr-web

> Unofficial. Not made by or affiliated with the Herdr team. Herdr, its name and logo belong to them.

The [Herdr](https://herdr.dev) app, in the browser. Your spaces, tabs and coding agents (Claude Code,
Codex, …) on every machine, with their real live terminals, from any browser or phone.

It is a client of [herdr-core](https://herdr.dev/core) (`hc`), the program that keeps terminals and
agents running on each machine. It looks and behaves like the Herdr desktop app (same layout, sizes,
colors, icons and sounds), and both can be used at the same time on the same machines: they show the
same live terminals and the same spaces and tabs.

## Works with Sac Herd

herdr-web and [Sac Herd](https://github.com/sacalito/herdr-app), the native iOS and Android app, are built to
work together on one hub:

- The app connects to herdr-web's herdr-core over SSH (`docker exec -i herdr-web herdr-core connect`) and shows
  the same machines, spaces, tabs and live terminals.
- herdr-web sends the app's push notifications (Needs you / Done, APNs + FCM): see **Native push** below.
- Same look: the app reuses herdr-web's themes, icons and code.

Each one also works alone.

## What it does

- **Spaces** in one list in the sidebar (each row names its machine; drag to reorder, + asks which machine); **agents** grouped Needs you / Done / Working / Idle, with how long ago.
- **Tabs and splits** of each space, as the Herdr app arranges them.
- **The real terminal** of every pane (xterm.js), on any machine, shared live with the Herdr app.
- **New space** (the + on a machine), **new terminal tab** (+ in the tab bar), **close tab** (asks first),
  **rename** (double-click a space or tab), **reorder** (drag spaces and tabs), **swap panes** (drag a pane header).
- **Send anything to an agent**: drop files or folders on a pane, paste a screenshot, or the paperclip. The
  file is copied to `/tmp/herdr-web/<terminal>/` on that agent's machine and its path is typed into the
  terminal without Enter (Claude Code shows it as `[Image #1]`). Any size.
- **Chat view** of every agent (Claude Code, Codex), the same as Sac Herd's: Chat | Terminal per pane (Ctrl/Cmd+J),
  messages, tool calls with diffs, thinking, todos, the live answer and status line, model / context / mode bar,
  questions as buttons (1-9), `/` commands and skills and `@` files with suggestions, attachments (drop, paste,
  paperclip), history and snippets, stop, resume a past session, search in a chat (Ctrl/Cmd+F) or across all
  agents (Ctrl/Cmd+K), new agent (Ctrl/Cmd+Shift+O). Local first: each chat is kept in the browser (IndexedDB)
  and opens at once; messages written offline wait and go out on reconnect.
- **Files**: browse the focused pane's folder on its machine, view text, images, PDF, video and audio,
  download any file.
- **Alerts**: the Herdr app's sounds in open tabs when an agent needs you or is done, and a desktop
  notification that opens its pane, also with no herdr-web tab open (Web Push, needs HTTPS). Desktop Chrome
  must still be running: on Linux/Windows turn on Settings > System > "Continue running background apps
  when Google Chrome is closed". iPhone: only from the home-screen app (iOS 16.4+).
- **Voice** on desktop (the browser's speech recognition, mic in the pane header; Auto / English /
  Español). On phones, the keyboard's own dictation.
- **Phones**: installable to the home screen; the sidebar becomes a drawer; a key bar adds Esc, Tab,
  Shift+Tab, Ctrl and arrows.
- **Status bar**: machine, branch, agent count, CPU / memory / disk of the machine.
- **Themes**: the Herdr app's own (graphite, ink, moss, paper, atom-one-dark) or System.
- **Machines** (bottom of the sidebar): the list (double-click a name to rename, Remove) and Add machine (over ssh, installs herdr-core there if missing).

- **Login**: one user and password (hash in `.env`), 30 days per browser; meant to sit behind Cloudflare Access too.

## How it works

```
browser ──HTTP + WebSockets──> herdr-web (Bun) ──one `hc connect`──> herdr-core (hub)
                                                                      │  ssh, one per machine
                                                    ┌─────────────────┼─────────────────┐
                                               herdr-core         herdr-core        herdr-core
                                               laptop             server-1          server-2
                                               (agents run here, in each machine's own core)
```

- **herdr-core is the hub.** herdr-web runs beside its own herdr-core, which reaches every other machine
  over ssh (`hc machine add`). Terminals and agents live in each machine's own core, so they keep running
  when herdr-web or the hub stops.
- **Spaces, tabs and splits** are each machine's `herdr-app` document, stored by that machine's core, in
  the Herdr app's format. herdr-web reads it, and writes it for new / rename / move / close with
  compare-and-set (a write made on a stale copy is refused and redone on the fresh one), so it and any
  Herdr app never overwrite each other.
- **Live view**: herdr-web follows herdr-core's event stream and pushes the whole picture to every open
  browser over one WebSocket. Each visible terminal has its own WebSocket, attached to the terminal
  through herdr-core (the same stream the Herdr app shows).
- **Chat** runs Sac Herd's own herdr-core client (`web/core/`, copied from herdr-app `src/core`) in the browser,
  over `/hc`: a WebSocket the server pipes to its own `herdr-core connect`. It reads each agent's transcript
  on its machine and only what is new, while herdr-core says the terminal changed.
- **Everything on a machine** (listing folders, reading or writing files, git branch, CPU load) is done
  through herdr-core on that machine (`machine.exec`, `file.write`), so it works the same on every machine.

## Run it (Docker, on a server)

Only Docker is needed. The image holds herdr-web, herdr-core and ssh.

```bash
git clone https://github.com/sacalito/herdr-web.git
cd herdr-web
cp .env.example .env          # then set the user and the password hash (below)
docker compose up -d          # builds the first time, then http://<server>:8080
```

**Login.** `.env` holds the one user and its password hash (argon2id). First hash, before the first start:

```bash
read -rsp 'Password: ' PW; echo; docker run --rm -e PW="$PW" oven/bun:1.4.5 bun -e 'const h = await Bun.password.hash(process.env.PW); console.log("HERDR_WEB_PASSWORD_HASH=\x27" + h.replaceAll("$", "\\$") + "\x27")'; unset PW
```

Paste the line it prints into `.env`. Later, to change the password: Settings >
Password hash in the page, paste the line it gives over the old one in `.env`, then `docker compose up -d`
(recreates the container with the new value). Every browser signs in again.

**Add your machines.** herdr-web uses an ssh key to reach them: your own `ssh/id_ed25519` + `ssh/id_ed25519.pub` (or `id_rsa`) if you put
them there (never committed), else one it makes the first time. Open Machines (bottom of the sidebar). It shows that public key:
put it in `~/.ssh/authorized_keys` of the user your agents run as on each machine (`root` on a server,
your own user on a desktop), then add `user@host`. A new host key is accepted by itself, and herdr-core is
installed on the machine if it has none or an old one. Use the same user your agents already run as:
herdr-core is per user, so another user means an empty machine.

**Data.** Everything that must survive is in `./data`, mounted as the container's home:

| `./data/…` | What |
|---|---|
| `.local/state/herdr-core`, `.config/herdr-core` | the hub's herdr-core: the machines it added, its state |
| `.ssh/` | the ssh key (`id_ed25519` / `id_rsa`, copied from `ssh/` on every start when present; without it an `id_ed25519` is made the first time Machines opens) and known hosts |
| `.config/herdr-web/settings.json` | space colors, machine order |

Delete the container or the image whenever you like; `docker compose up -d --build` brings it back with
everything in place. Back up `./data` (it holds a private key).

**Update**: `git pull && docker compose up -d --build`. herdr-core is the latest release at build time;
pin it with `HC_VERSION=0.1.21 docker compose build`.

**Settings** (`.env`, or the environment, before `docker compose up`):

| Variable | Default | What |
|---|---|---|
| `HERDR_WEB_PORT` | `8080` | port on the server |
| `HERDR_WEB_BIND` | `0.0.0.0` | address on the server (`127.0.0.1` when a tunnel on the same server is the only way in) |
| `HERDR_WEB_THEME` | `system` | default theme for browsers that have not picked one (`system`, `graphite`, `ink`, `moss`, `paper`, `atom-one-dark`); in `.env` |
| `HERDR_WEB_NAME` | `herdr-web` | name shown as page title, logo text and in messages (changing it signs every browser out) |
| `HERDR_WEB_PUSH_SUBJECT` | this repo's URL | contact (`mailto:` or `https:`) sent to push services with notifications |
| `HC_VERSION` | latest | herdr-core version built into the image |
| `HERDR_WEB_APNS_KEY_FILE` | off | native iOS push (below): the APNs `.p8` key inside the container, e.g. `/keys/apns.p8` |
| `HERDR_WEB_APNS_KEY_ID`, `HERDR_WEB_APNS_TEAM_ID` | off | that key's id and your Apple team id |
| `HERDR_WEB_APNS_TOPIC` | off | the iOS app's bundle id |
| `HERDR_WEB_APNS_ENV` | `production` | `sandbox` for a development build of the app (TestFlight and App Store = `production`) |
| `HERDR_WEB_FCM_SERVICE_ACCOUNT_FILE` | off | native Android push (below): the Firebase service account's JSON key inside the container, e.g. `/keys/fcm.json` |

**Native push (phone app)**: a phone app connected to this hub writes its push token into the hub core's
`sacherd-push` document; herdr-web sends it Needs you / Done (iPhone: APNs, Android: FCM), also when the app is
closed and even while a browser tab shows that pane. iPhone: put the key in `ssh/apns.p8` (mounted read-only at
`/keys`, gitignored) and set the four `HERDR_WEB_APNS_*` in `.env`. Android: put the Firebase service account key
(Project settings > Service accounts > Generate new private key; FCM API enabled) in `ssh/fcm.json` and set
`HERDR_WEB_FCM_SERVICE_ACCOUNT_FILE=/keys/fcm.json`. Then `docker compose up -d`. Each platform works on its own.
Test: `POST /api/push/test-native` while signed in (one line per phone), or `docker compose exec herdr-web bun
server/apns.ts --test <ios token>` / `bun server/fcm.ts --test <android token>`. "Dead token" answers (APNs 400
BadDeviceToken or 410, FCM UNREGISTERED or an invalid token) take that phone off the list.

Logs: `docker compose logs -f`. Health: `curl http://<server>:8080/api/health`.

## Develop

[Bun](https://bun.sh) 1.4+ and a herdr-core on the same machine (`~/.local/bin/herdr-core`, or `HC_BIN`).

```bash
bun install
bun run dev          # http://0.0.0.0:8080, restarts on every change
bun run typecheck
```

Run this way, herdr-web uses your own herdr-core, so "This computer" shows too (renamable: double-click).
`HERDR_WEB_LOCAL=0` hides it, as in Docker. `http://localhost:8080/?preview` draws the page without
attaching terminals (screenshots, tests).

## Limits

- Linux machines (folder listing, CPU / memory / disk read Linux tools).
- One user only. Put Cloudflare Access in front too, or keep it on a trusted network.
- A terminal is shared by everyone looking at it: the last one typing in it sets its size, so the Herdr
  app may show it at the browser's size until you use the app again (as with tmux).

## Credits

The herdr-core connection and terminal stream follow [Ovis](https://github.com/devswha/ovis) (MIT), see
`THIRD_PARTY_NOTICES.md`. Program icons, sounds, logo, colors and layout are the Herdr app's (icons'
licenses in `web/herdr-icons/`).

## License

Apache-2.0 (`LICENSE`). Third-party parts keep their own licenses (`THIRD_PARTY_NOTICES.md`).
