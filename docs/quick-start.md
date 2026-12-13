# Quick start

This page gets one server running and one session open. For access modes, updates, and backups, read
[Running HADAL](running.md).

## Requirements

- Node.js 22.19 or newer.
- Linux, macOS, or Windows. Linux is the most tested.
- Chromium, Chrome, Brave, or Edge on the server for the built-in browser. HADAL runs without it.

## Install and start

```bash
npm install -g @tcrypt/hadal
hadal
```

From a checkout:

```bash
git clone https://github.com/T-Crypt/hadal.git
cd hadal
npm install
npm start
```

The launcher asks how your devices should connect. It then prints a sign-in link and a QR code. The link is the
owner's key: keep it private. `--rotate-token` replaces it and signs out every device that used it.

While the server runs, these keys work in its terminal:

| Key | What it does       |
| --- | ------------------ |
| `q` | Quit               |
| `r` | Restart the server |
| `a` | Change access      |
| `o` | Open in a browser  |
| `s` | Show the QR code   |

Press `o` to open the app, or open the printed link.

## Access modes

| Mode              | Who can connect      | Notes                                                      |
| ----------------- | -------------------- | ---------------------------------------------------------- |
| `local`           | This machine         | `127.0.0.1`; bring your own tunnel                         |
| `lan`             | Your local network   | Plain http                                                 |
| `tailscale`       | Your tailnet         | Plain http on the tailnet address                          |
| `tailscale-serve` | Your tailnet         | https at the tailnet name; needs `tailscale` 1.52 or newer |
| `cloudflare`      | Anyone with the link | Free https quick tunnel; needs `cloudflared`               |

Pick a mode in the launcher, or pass `--access`. [Running HADAL](running.md#remote-access) has the setup for each
mode. Use an https mode for a phone's notifications and dictation.

## Add a model provider

HADAL needs a model before a session can answer. Choose one:

- In the app, open **Providers** and add a provider, or sign in to a subscription.
- For a local server or another OpenAI-compatible endpoint, add the **OpenAI Compatible** row with its base URL,
  optional key, and models.
- In a terminal, run `npx pi` and `/login`.

## Start a session

1. Open the sign-in link.
2. Choose **New** (or press Alt+N) and pick a folder.
3. Type a message and send it.

With Lancet Guard on, a risky tool call waits for an approval above the message box. Allow or deny it. Esc twice
stops a run. The run stays on the server if you close the tab or the terminal.

`hadal cli` joins the same session from a terminal. See [the terminal client](cli.md).

## Open it on a phone

Open the same address on the phone, or scan the QR code the launcher prints. Add HADAL to the home screen for a
standalone app, notifications, and Android sharing. [The phone guide](phone.md) covers the steps.

## Next

- [The phone guide](phone.md): home-screen app, one-hand controls, notifications.
- [Features](features.md): what HADAL does, in short bullets.
- [Running HADAL](running.md): remote access, updates, and backups.
- [Docker and Podman](docker.md) or [systemd](systemd.md): run it as a service.
- [Writing extensions](extensions.md): add tools, pages, and commands.
