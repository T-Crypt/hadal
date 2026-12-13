<p align="center">
    <img src="site/hero.svg" alt="HADAL: a self-hosted agent harness. A live run console works while a sounding line crosses the deep." width="100%">
</p>

<p align="center">
    <a href="https://github.com/T-Crypt/hadal/releases"><img src="https://img.shields.io/github/v/release/T-Crypt/hadal?style=flat-square&color=65D9FF&label=release" alt="Latest release"></a>
    <a href="https://github.com/T-Crypt/hadal/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/T-Crypt/hadal/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A5%2022.19-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22.19 or newer"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65D9FF?style=flat-square" alt="MIT license"></a>
    <a href="https://t-crypt.github.io/hadal/docs/"><img src="https://img.shields.io/badge/docs-t--crypt.github.io-91A9BC?style=flat-square" alt="HADAL documentation"></a>
</p>

<p align="center">
    <a href="#what-it-does">What it does</a> ·
    <a href="#extensions">Extensions</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#command-line">Command line</a> ·
    <a href="#development">Development</a>
</p>

---

## What it is

HADAL runs agent sessions on a machine you own. The server keeps every run, tool call, and subagent in SQLite, so
work survives a restart. A browser, a phone, and `hadal cli` are tabs on the same session. Invites and roles let
several people share one. Any OpenAI-compatible endpoint works, local or cloud, from one GPU to a rack.

It is built for self-hosted models: a prompt prefix that stays byte-stable, context pruned before it is
summarised, requests that queue per model, and a run that keeps the engine holding its cache. A prompt change
stays only if it holds or improves the same task, model, and server ([measured numbers](docs/performance.md)).

<p align="center">
    <img src="site/shots/desktop.webp" alt="HADAL on a desktop, mid-session" width="82%">
</p>

## What it does

- **Durable runs.** Every model call, tool call, and subagent is stored as it happens. Restart the server mid-run
  and the work continues. Reconnect a tab and it catches up on everything it missed.
- **One session, several people.** Invite people to watch or steer. Presence, roles, a side chat the agent does not
  see, and approvals that wait for a person.
- **Any model, local or cloud.** Any OpenAI-compatible endpoint, in any number. Requests take turns per model, and
  a run keeps its engine between tool calls.
- **Routers.** A task runs through stages (plan, implement, review, fix, ship), each a fresh subagent on the model
  and effort you choose, built in a visual editor.
- **Subagents and teams.** Roles with their own instructions, model, thinking level, tools, and skills. A waiting
  subagent returns its answer as the call's result.
- **Phone first.** Push notifications, dictation, sharing from other apps, and a home-screen app. The same session
  is on the desktop.
- **SSH hosts.** Run `bash`, `read`, `write`, and `edit` on another machine without leaving the session.
- **Guarded calls.** Lancet Guard checks `bash`, `background`, `write`, and `edit` calls and asks before risky ones
  run. Plan mode allows only calls marked read-only.
- **Lantern.** An assistant that starts, follows, and reports on your sessions, and watches GitHub repositories and
  pull requests for you.
- **Live editing.** No build step. Change HADAL while it runs, and add your own extensions while every open tab
  reloads.
- **Browser and artifacts.** A per-session Chromium page, versioned HTML, Markdown, and SVG cards, and a sandbox
  for their scripts.
- **Context economy.** A byte-stable prefix, pruning before summarisation, a read cap with a map of what it
  skipped, a loop guard, and tool search.

The [feature tour](docs/features.md) covers the rest, from the message queue to schedules, goals, and triggers.

## Extensions

HADAL's own features are extensions on Pi Durable. Built-ins include:

| Group    | Modules                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------- |
| Sessions | `subagents`, `agent-teams`, `routers`, `schedules`, `goals`, `triggers`, `memory`, `session-tags`, `todo` |
| Context  | `prompt`, `pruner`, `read-economy`, `read-first`, `tool-search`, `today`                                  |
| Calls    | `loop-guard`, `tool-repair`, `bash-timeout`, `quiet-shell`                                                |
| Work     | `artifacts`, `design`, `diagrams`, `codemode`, `browser`, `hosts`, `background`, `ask`, `ask-someone`     |
| App      | `gallery`, `updates`, `guard`, `plan`, `pip`, `anthropic-subscription`                                    |

A module can add a tool, a prompt section, a hook, a route, a page, a rail button, a slash command, or a durable
task. The owner turns modules on and off in **Menu → Extensions**, and a change reaches every session at once.

**Store.** **Menu → Extensions → Discover** lists extensions and themes from a reviewed index. Each entry shows its
source, its files, and what it adds before you install it. Files come from a pinned commit and are checked against
the index's SHA-256. Installs start off, updates show a diff, and a revocation is visible. The store ships with a
starter index; the owner can point it at another index in the same sheet.

**Write one.** A drop-in is one `.ts` file in `~/.hadal/extensions/` that default-exports `(host, web)`. It survives
HADAL updates and stays off until the owner turns it on. Start with the [extension guide](docs/extensions.md), or
copy a tested [example](docs/examples/).

## Quick start

Requires Node.js 22.19 or newer on Linux, macOS, or Windows.

```bash
npm install -g @t-crypt/hadal
hadal
```

The launcher asks how your devices should connect, then prints a sign-in link and a QR code. The link is the
owner's key: keep it private.

From a checkout:

```bash
git clone https://github.com/T-Crypt/hadal.git
cd hadal
npm install
npm start
```

Add a provider in the app, or sign in first from the terminal app (`npx pi`, then `/login`). The full first-run
flow, remote access modes, updates, and backups are in [docs/running.md](docs/running.md). Docker and Podman:
[docs/docker.md](docs/docker.md). systemd: [docs/systemd.md](docs/systemd.md).

## Command line

`hadal cli` is a tab in a session, not a second app. It uses the same database and tab protocol as the browser.

```bash
hadal cli                     # join the last session here, or start one
hadal cli --session 12        # join the session open at /s/12
hadal run -p "run the tests"  # one message, wait for the run, exit 0, or 1 if it failed
```

The run lives on the server. Ctrl+C detaches and prints the command to return with. Closing the terminal does not
stop the work. [docs/cli.md](docs/cli.md) covers the rest, including approvals, `/stop`, `/open`, and `--json`.

## Documentation

- [Documentation site](https://t-crypt.github.io/hadal/docs/): the whole set, searchable.
- [Quick start and remote access](docs/running.md)
- [Features](docs/features.md)
- [The terminal client](docs/cli.md)
- [Writing extensions](docs/extensions.md)
- [Performance](docs/performance.md)
- [Roadmap](docs/ROADMAP.md)

## Development

```bash
npm run check       # type-check
npm run check:web   # type-check web/
npm run lint        # layout rules
npm test            # server tests with a scripted model
```

`npm run format` applies the layout rules. `node test/serve.ts` runs a throwaway copy to test a change on.
[CONTRIBUTING.md](CONTRIBUTING.md) tells how to send a change. [AGENTS.md](AGENTS.md) tells how to edit HADAL safely
from inside itself.

> [!WARNING]
> Anyone who can steer a session can make the agent run commands on this machine, as you. Invite only people you
> would trust at your keyboard. View-only users cannot make the agent act. [SECURITY.md](SECURITY.md) says what is
> protected and what is not.

## Origins

HADAL began as a fork of [Pi Pocket](https://github.com/TannerMidd/pi-pocket) by Tanner Middleton and broke away at
Pi Pocket 0.28.2. It runs agents on [Pi Durable](https://earendil.com/posts/pi-durable/) and the model runtime from
Earendil. HADAL is independent and not affiliated with either project.

## License and support

[MIT](LICENSE), keeping the original Pi Pocket notice. Bundled fonts keep their own licenses, beside them in
[web/fonts/](web/fonts/). One dependency is not MIT: HEIC photos are decoded with
[libheif-js](https://github.com/catdad-experiments/libheif-js) (LGPL-3.0), an ordinary npm package you can replace.

If HADAL is useful to you, you can support its work on [Ko-fi](https://ko-fi.com/tcrypt).
