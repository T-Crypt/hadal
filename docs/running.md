# Running HADAL

This page covers install, first start, remote access, and updates. [features.md](features.md) tours what the app
does, and [cli.md](cli.md) covers the terminal client.

## Requirements

HADAL needs Node.js 22.19 or newer. It runs on Linux, macOS, and Windows; Linux is the most tested. The built-in
browser needs Chromium, Chrome, Brave, or Edge on the server. Docker and Podman work too ([docker.md](docker.md)),
and systemd can run it as a service ([systemd.md](systemd.md)).

## Quick start

```bash
npm install -g @t-crypt/hadal
hadal
```

From a checkout:

```bash
git clone https://github.com/T-Crypt/hadal.git
cd hadal
npm install
npm start
```

The launcher asks how your devices should connect, then prints a sign-in link and a QR code. The link is the
owner's key: keep it private. `--rotate-token` replaces it and signs out every device that used it.

While the server runs, these keys work in its terminal:

| Key | What it does       |
| --- | ------------------ |
| `q` | Quit               |
| `r` | Restart the server |
| `a` | Change access      |
| `o` | Open in a browser  |
| `s` | Show the QR code   |

Sign in to a model provider in the terminal app (`npx pi`, then `/login`), or later in the app's Providers sheet.
The app also adds an OpenAI-compatible endpoint from Providers: a base URL, an optional key, and the models to
show. [features.md](features.md) covers the full first-run flow.

## Remote access

Choose a mode in the launcher, or pass `--access`:

| Mode              | Who can connect      | Notes                                                      |
| ----------------- | -------------------- | ---------------------------------------------------------- |
| `local`           | This machine         | `127.0.0.1`; bring your own tunnel                         |
| `lan`             | Your local network   | Plain http                                                 |
| `tailscale`       | Your tailnet         | Plain http on the tailnet address                          |
| `tailscale-serve` | Your tailnet         | https at the tailnet name; needs `tailscale` 1.52 or newer |
| `cloudflare`      | Anyone with the link | Free https quick tunnel; needs `cloudflared`               |

`tailscale-serve` needs `tailscale` on your `PATH`, signed in, with MagicDNS and HTTPS certificates enabled, and
your user set as tailscaled's operator when the launcher is not root
(`sudo tailscale set --operator=$USER`).

Other options: `--port` (8787), `--cwd`, `--data`, `--host`, and `-y` to reuse the last access choice.
`npm start -- --help` lists them all. Environment variables use the `HADAL_` prefix; the older `PI_POCKET_` names
are still read. [features.md](features.md) lists each one.

> [!WARNING]
> Anyone who can steer a session can make the agent run commands on this machine, as you. That reaches your files,
> HADAL's own settings and tokens, and its code. Invite only people you would trust at your keyboard. View-only
> users cannot make the agent act. [SECURITY.md](../SECURITY.md) says what is protected and what is not.

## Updates

Menu → **Update HADAL** updates a global npm install and a checkout the service user owns. By hand:

```bash
npm install -g @t-crypt/hadal@latest
```

For a checkout, stop the server, back up the data folder, pull, run `npm install`, and start again. The update sheet
shows the running version, the newest release with its notes, and the state of the checkout. [releases.md](releases.md)
covers stable releases and betas.

## Data and backups

The data folder is `~/.hadal/` (`HADAL_DIR` names another). It holds `config.json` for people, roles, tokens,
invites, and settings, and `hadal.sqlite` for every session. Extensions and themes have their own folders there.
Copy that folder to back it up. Do not edit its files while the server runs; change data through the app.

HADAL's own Pi files stay in `~/.pi/agent/`: sign-ins, models, `AGENTS.md`, skills, and prompt templates. HADAL
reads them where it needs them. Change them through the app, or through Pi's own terminal app.
