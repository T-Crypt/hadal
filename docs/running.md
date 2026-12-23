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

Other options: `--port` (8787), `--cwd`, `--data`, `--host`, `--socket PATH`
([below](#behind-a-reverse-proxy-on-a-unix-socket)), and `-y` to reuse the last access choice. `npm start -- --help`
lists them all. Environment variables use the `HADAL_` prefix (`HADAL_ACCESS`, `HADAL_PORT`, `HADAL_DIR`,
`HADAL_HOST`, `HADAL_SOCKET`, `HADAL_GUARD`). The older `PI_POCKET_` names are deprecated aliases for this release:
HADAL reads both, and the `HADAL_` name wins when both are set.

> [!WARNING]
> Anyone who can steer a session can make the agent run commands on this machine, as you. That reaches your files,
> HADAL's own settings and tokens, and its code. Invite only people you would trust at your keyboard. View-only
> users cannot make the agent act. [SECURITY.md](../SECURITY.md) says what is protected and what is not.

## Behind a reverse proxy on a Unix socket

`--socket PATH` (or `HADAL_SOCKET`) makes the server listen on a Unix socket instead of a TCP port, for a reverse
proxy on the same machine, such as Caddy or nginx. Use it on a machine that other people share: while the server
restarts, any user can take a free TCP port and receive requests meant for HADAL, sign-in cookies included. A socket
inside a restricted folder keeps them out.

`--socket` replaces `--access`, `--host`, and `--port`: it cannot be combined with them, and their environment
variables are ignored for the server. The launcher starts no tunnel and runs no `tailscale serve` for it, not even to
clear a stale mount, and its `a` and `o` keys do nothing. It prints the owner's sign-in path (`/login?token=...`):
open it at the proxy's address. An empty `--socket` argument is an error, not a fallback to a TCP port; an empty
`HADAL_SOCKET` stays unset.

The folder is the security boundary. HADAL checks it before listening and does not start when:

- the folder is a symlink, or the path goes through one;
- another user than the server's (or root) owns the folder, or its group or others can write to it;
- another user can write to a folder above it, unless that folder is sticky, as `/tmp` is;
- the path is a file, a folder, or a symlink: HADAL never follows or removes one;
- the path is missing, not absolute and normalized, or too long (the error names the path and the byte limit);
- a server answers on the socket already.

A socket that nothing answers on, as a killed server leaves, is replaced. The new socket gets mode `0660`, so the
folder's group can connect. Closing the server removes the socket. To let only the server's user and the proxy reach
it, give the folder the proxy's group and mode `2750`:

```bash
sudo install -d -o hadal -g caddy -m 2750 /run/hadal
hadal --socket /run/hadal/hadal.sock
```

The proxy must bind to loopback only. In this lab, publish it over the tailnet with `tailscale serve`; do not bind a
public interface. Only `jellyfin.ttindall.com` is public.

```caddyfile
:8080 {
    bind 127.0.0.1
    reverse_proxy unix//run/hadal/hadal.sock
}
```

Caddy keeps idle connections longer than HADAL does: also set `HADAL_KEEPALIVE_SECONDS=125`, as below. With nginx
(as `www-data`, in the server's group):

```nginx
server {
    listen 127.0.0.1:8080;
    location / {
        proxy_pass http://unix:/run/hadal/hadal.sock:;
        proxy_http_version 1.1;
        # Uploads: nginx takes only 1 MB by default.
        client_max_body_size 50m;
        # $http_host keeps a port that is not the default one.
        proxy_set_header Host $http_host;
        proxy_set_header X-Forwarded-Host $http_host;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Sign-in works as on a port: the owner's link, invites, the `HttpOnly` cookie, and the `X-Pocket` header on every
change. HADAL trusts no client address, on a port or on a socket, so the socket lets nobody past sign-in. Invite links
and the cookie's `Secure` flag come from the `X-Forwarded-Host` (else `Host`) and `X-Forwarded-Proto` headers. Caddy
sets them by itself, and nginx needs the lines above. Let the proxy set them and do not pass on a client's: a wrong
value gives wrong invite links, not access.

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
