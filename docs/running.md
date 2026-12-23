# Running HADAL

This page covers requirements, remote access, updates, and backups. [Quick start](quick-start.md) installs HADAL
and starts the first session, [phone.md](phone.md) covers the phone, and [cli.md](cli.md) covers the terminal
client.

## Requirements

HADAL needs Node.js 22.19 or newer. It runs on Linux, macOS, and Windows; Linux is the most tested. The built-in
browser needs Chromium, Chrome, Brave, or Edge on the server. Docker and Podman work too ([docker.md](docker.md)),
and systemd can run it as a service ([systemd.md](systemd.md)).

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
`npm start -- --help` lists them all. Environment variables use the `HADAL_` prefix (`HADAL_ACCESS`,
`HADAL_PORT`, `HADAL_DIR`, `HADAL_HOST`, `HADAL_GUARD`). The older `PI_POCKET_` names are deprecated aliases for this release: HADAL reads both, and the `HADAL_` name wins when both are set.

> [!WARNING]
> Anyone who can steer a session can make the agent run commands on this machine, as you. That reaches your files,
> HADAL's own settings and tokens, and its code. Invite only people you would trust at your keyboard. View-only
> users cannot make the agent act. [SECURITY.md](../SECURITY.md) says what is protected and what is not.

## Updates

Menu → **Update HADAL** updates a global npm install and a checkout the service user owns. By hand:

```bash
npm install -g @tcrypt/hadal@latest
```

For a checkout, stop the server, back up the data folder, pull, run `npm install`, and start again. The update sheet
shows the running version, the newest release with its notes, and the state of the checkout. [releases.md](releases.md)
covers stable releases and betas.

## Data and backups

The data folder is `~/.hadal/` (`HADAL_DIR` names another). It holds `config.json` for people, roles, tokens,
invites, and settings, and `hadal.sqlite` for every session. Extensions and themes have their own folders there.
Copy that folder to back it up. Do not edit its files while the server runs; change data through the app.

Before Pi Durable migrates `hadal.sqlite` to a newer schema, HADAL writes a complete standalone backup to
`backups/hadal-v<from schema>-<UTC timestamp>.sqlite` inside the data folder and logs its path. A database that is
absent, empty, or already current makes no backup. If the backup fails, HADAL stops with an error before opening or
changing the database. HADAL never overwrites or deletes old backups; each is a full copy, so check free disk space
and remove old ones yourself when you are sure. To back up by hand from a git checkout, run
`node scripts/backup-db [DATA_DIR]` (or `npm run backup-db -- DATA_DIR`). It uses SQLite's online backup API, so it
includes WAL content and is safe with the server stopped or running.

HADAL's own Pi files stay in `~/.pi/agent/`: sign-ins, models, `AGENTS.md`, skills, and prompt templates. HADAL
reads them where it needs them. Change them through the app, or through Pi's own terminal app.
