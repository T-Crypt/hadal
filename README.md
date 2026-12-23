<p align="center">
    <img src="site/hero.svg" alt="HADAL: a self-hosted agent harness. A live run console works while a sounding line crosses the deep." width="100%">
</p>

<p align="center">
    <a href="https://github.com/T-Crypt/hadal/releases"><img src="https://img.shields.io/github/v/release/T-Crypt/hadal?style=flat-square&color=65D9FF&label=release" alt="Latest release"></a>
    <a href="https://www.npmjs.com/package/@tcrypt/hadal"><img src="https://img.shields.io/npm/v/@tcrypt/hadal?style=flat-square&color=65D9FF&label=npm" alt="npm version"></a>
    <a href="https://www.npmjs.com/package/@tcrypt/hadal"><img src="https://img.shields.io/npm/dm/@tcrypt/hadal?style=flat-square&color=65D9FF&label=downloads" alt="npm downloads"></a>
    <a href="https://github.com/T-Crypt/hadal/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/T-Crypt/hadal/ci.yml?branch=main&style=flat-square&label=ci" alt="CI"></a>
    <a href="https://nodejs.org"><img src="https://img.shields.io/badge/node-%E2%89%A5%2022.19-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js 22.19 or newer"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-65D9FF?style=flat-square" alt="MIT license"></a>
    <a href="https://t-crypt.github.io/hadal/docs/"><img src="https://img.shields.io/badge/docs-t--crypt.github.io-91A9BC?style=flat-square" alt="HADAL documentation"></a>
    <a href="https://github.com/T-Crypt/hadal/stargazers"><img src="https://img.shields.io/github/stars/T-Crypt/hadal?style=flat-square&color=65D9FF&label=stars" alt="GitHub stars"></a>
</p>

<p align="center">
    <a href="#what-it-does">What it does</a> ·
    <a href="#quick-start">Quick start</a> ·
    <a href="#extensions">Extensions</a> ·
    <a href="#command-line">Command line</a> ·
    <a href="#documentation">Docs</a> ·
    <a href="#development">Development</a>
</p>

---

## What HADAL is

HADAL is a self-hosted agent harness. It runs agent sessions on a machine you own, stores every run, tool call,
and subagent in SQLite, and serves the same session to a browser, a phone, and a terminal. Any OpenAI-compatible
endpoint works, local or cloud.

<p align="center">
    <picture>
        <source media="(prefers-color-scheme: light)" srcset="site/shots/desktop-light.webp">
        <img src="site/shots/desktop.webp" alt="HADAL on a desktop, mid-session" width="82%">
    </picture>
</p>

## What it does

**Run and resume**

- Every model call, tool call, queued message, and subagent is durable; a restart resumes the run.
- Steer, queue, or stop a message while HADAL works.
- Fork at a reply, retry a message, or start a new context with a handoff note.
- Plan mode runs read-only; schedules, goals, and done-when checks keep long work moving.
- Memory keeps project lessons; HADAL proposes changes and the owner approves them. Find and export are built in.

**Work with people**

- A browser, a phone, and `hadal cli` share one live session.
- Invite people to watch or steer, with owner, guest, and viewer roles.
- Take turns, with presence, side chat, and approvals that wait for a person.
- Push notifications, a home-screen app, profile pictures, and session tags.

**Models and context**

- Any OpenAI-compatible endpoint, with a model and thinking level per session.
- Requests queue per model, so sessions on the same local model keep it loaded.
- A byte-stable prompt prefix, pruning before summarisation, and a prompt cache keeper.
- Tool search loads rarely used tools only when a task needs them.
- Spend limits, provider limit waits, and a session readout for context and cost.

**Tools**

- `bash`, `read`, `write`, `edit`, and `!` shell commands in the session's folder.
- Exact edits by default, with an anchored edit style that replaces a line by its text, 12-character hash, and replacement.
- SSH hosts with one kept connection; background tasks with live logs and stop.
- Files, changes, git branch, and git worktrees.
- A built-in browser and versioned HTML, Markdown, and SVG artifacts.
- Webhooks, pull request watches, and repository watches.
- Folder locks and Lancet Guard approvals.

**Agents and automation**

- Subagents, background subagents, and Agent Teams with their own conversations.
- Routers run a task through stages you configure, such as plan, implement, review, fix, and ship.
- Lantern, an assistant for sessions, GitHub watches, and follow-ups.
- Extensions add tools, prompt sections, hooks, routes, pages, and slash commands.
- Themes, fonts, layout, density, motion, and live code editing.

## Extensions

HADAL's own features are extensions on Pi Durable. Turn them on in **Menu → Extensions**. Built-ins cover sessions,
context, calls, work, and the app, from `subagents` and `routers` to `artifacts`, `browser`, `hosts`, and `guard`.

**Store.** **Discover** lists extensions and themes from a reviewed index. Each entry shows its source, files, and
what it adds. HADAL installs from a pinned commit and checks each file against the index's SHA-256. Updates show a
diff; a revoked entry says so.

**Write one.** A drop-in is one `.ts` file in `~/.hadal/extensions/` that default-exports `(host, web)`. It stays
off until the owner turns it on. Start with the [extension guide](docs/extensions.md).

## Quick start

Requires Node.js 22.19 or newer on Linux, macOS, or Windows.

```bash
npm install -g @tcrypt/hadal
hadal
```

The launcher asks how your devices should connect, then prints a sign-in link and a QR code. Keep the link private.
Add a provider in the app, or run `npx pi` and `/login` first.

Behind a reverse proxy on the same machine (Caddy or nginx), `hadal --socket PATH` listens on a Unix socket instead
of a TCP port and starts no tunnel. Its folder owns access; see
[docs/running.md](docs/running.md#behind-a-reverse-proxy-on-a-unix-socket).

- Remote access, updates, and backups: [docs/running.md](docs/running.md).
- Phone setup and one-hand use: [docs/phone.md](docs/phone.md).
- Docker and Podman: [docs/docker.md](docs/docker.md). systemd: [docs/systemd.md](docs/systemd.md).

## Command line

`hadal harness` manages the canonical harness config (`harness.yaml`): `init`, `validate`, `show`, `import`, and
`export` for other harnesses ([docs/harness-config.md](docs/harness-config.md)).

`hadal cli` is a tab in a session, not a second app. It uses the same database and tab protocol as the browser.

```bash
hadal cli                     # join the last session here, or start one
hadal cli --session 12        # join the session open at /s/12
hadal run -p "run the tests"  # one message, wait for the run, exit 0, or 1 if it failed
hadal acp                     # serve ACP on stdio for Zed, JetBrains, and Neovim
hadal conformance --base-url http://127.0.0.1:9090/v1 --model <model> --min-score 90
hadal ledger summary --json   # run outcomes, repeated errors, proposals, and metrics from ledger.sqlite
hadal endpoints list --json   # configured OpenAI-compatible endpoints and their safe summaries
```

Ctrl+C detaches and prints the command to return with. The run stays on the server.
[docs/cli.md](docs/cli.md) covers approvals, `/stop`, `/open`, and `--json`.
`hadal conformance` scores a served model's tool calls before it gets a role
([docs/conformance.md](docs/conformance.md)). `hadal acp` maps editor sessions over ACP onto durable HADAL
sessions ([docs/acp.md](docs/acp.md)).

## Documentation

- [Documentation site](https://t-crypt.github.io/hadal/docs/): every page, searchable, with archived docs for each stable release.
- [Quick start](docs/quick-start.md) and [phone guide](docs/phone.md).
- [Features](docs/features.md): what each feature does, in short bullets.
- [The terminal client](docs/cli.md), [ACP for editors](docs/acp.md), [tool-call conformance](docs/conformance.md), [the run ledger](docs/ledger.md), [the endpoint registry](docs/endpoints.md), and [performance](docs/performance.md).
- [Harness config](docs/harness-config.md): `harness.yaml`, `hadal harness`, and exporters for other harnesses.
- [Writing extensions](docs/extensions.md) and [the roadmap](docs/ROADMAP.md).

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
