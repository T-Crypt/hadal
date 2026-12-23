# Changelog

Notable changes in each HADAL release. Release notes are written in the release pull request following
[docs/release-notes.md](docs/release-notes.md); the tag and GitHub release are the published record
([docs/releases.md](docs/releases.md)).

## Updating this file

Before tagging a release, add its entry at the top under a new `## [X.Y.Z] - YYYY-MM-DD` heading:

- Use the release notes from the release pull request (or the GitHub release once published) and keep their plain
  wording, sections, and user-facing facts. Do not add details that are not in the release notes, tag, or commits.
- Match the version to `package.json` and the `vX.Y.Z` tag, and use the tag date.
- Leave out release candidates and betas unless the final release notes do not cover a change people saw in them.
- Keep the newest release first. Link each version to its GitHub release.

## [0.31.0](https://github.com/T-Crypt/hadal/releases/tag/v0.31.0) - 2026-12-23

HADAL 0.31.0: a new shell, MCP and editor sessions, safer commands, and a harness that records and reviews its own work.

### New

- **A new shell.** A floating dock, a navigator that pins or floats, a collapsible inspector for the agent, session, files, browser, people and activity, a floating command surface, an Atlas home view, and Capabilities and Activity hubs. The phone flow is unchanged.
- **MCP servers and LSP diagnostics.** Servers from `mcp-servers.json` or the MCP setting connect live, reconnect, and reach the model through tool search and codemode. A `lsp_diagnostics` tool reports errors from configured language servers after an edit.
- **Sandbox mode.** Read-only, workspace-write (default), and full access modes wrap local shell and codemode commands in bubblewrap, with the network off unless allowed. A missing bubblewrap warns and falls back.
- **Model profiles and conformance.** Profiles pick behavior from architecture, expert count and context, with owner overrides. A 40-scenario conformance runner scores a served model's tool calls before it gets a role.
- **ACP for editors.** `hadal acp` serves HADAL over ACP on stdio for Zed, JetBrains and Neovim, mapping sessions onto durable HADAL sessions with streamed replies, tool calls, approvals and cancel.
- **Lighter sessions.** The live session list carries active sessions only, the archive is paged and searchable, archived rooms load on demand, and bulk archive commits in batches of 50.
- **Anchored edits.** An optional edit style replaces a line by its text, 12-character hash and replacement, with exact edits still the default.
- **Database backups.** HADAL backs up `hadal.sqlite` before a one-way schema migration, and `scripts/backup-db` makes a backup on demand.
- **A run ledger and self-improvement.** Runs, tool failures, fixes and approvals are recorded with privacy bounds. Repeated errors become proposals for lessons or notes that only the owner can approve. A summary and weekly metrics are built in.
- **One harness config.** `harness.yaml` holds roles, skills, MCP servers and policies, and `hadal harness` validates, imports and exports it for HADAL, Pi, OMP, Claude, OpenCode, Codex and Empryo. Homelab reads the same source.
- **An endpoint registry.** `endpoints.json` adds health, load, locality and fair queues to OpenAI-compatible endpoints, with a Berth gateway preset and a documented ModelHelm contract.
- **Docs by release.** The docs site keeps a version picker and an archived build for each stable release. Stable releases now target every other Friday.
- **A Unix socket.** `--socket` serves HADAL on a Unix socket for a reverse proxy, with no TCP port.

### Improved

- **Clearer names inside HADAL.** Internal `pocket` names are now `hadal` names, while stored data, public APIs, extension names and `PI_POCKET_*` variables keep working as aliases.
- **Command and app code split.** The largest server files are now focused modules, making their parts easier to read and test.
- **Accessibility and CI.** Browser tests run in CI with a pinned Chromium, all 24 palettes pass axe checks, and a separate conformance job runs on localhost fixtures.
- **Parity table.** `docs/parity.md` regenerates from the current README and code.

### Fixed

- **Commands failed under the sandbox** when the D-Bus session bus sat inside a runtime folder the sandbox also masked. The sandbox now skips masks already covered by a masked directory.
- **Background daemons and SSH masters stopped leaking.** Locked commands use a private D-Bus session, and SSH hosts reuse a checked master connection and clean up stale sockets.
- **A linked-session read rechecks permission** after its final await, so a permission change during the read cannot leak an answer.
- **Markdown file links** with `#fragment` or line suffixes resolve to the right file.
- **Artifact bundles** keep the right base path behind an HTTPS reverse proxy.

### Security

- **Folder locks and sandboxes** keep commands out of locked folders and masked runtime paths, and warn clearly when bubblewrap is missing.
- **Endpoint and harness secrets** stay as environment or command references and never appear in status, previews, logs or generated files.

### For theme and extension authors

- **Hadal names.** `HadalHost` and `HadalApp` are the primary names. `PocketHost`, `PocketApp`, `types/pocket.d.ts`, `pocketVersion` and `pocketPackage` remain as aliases.
- **`HADAL_*` environment names.** New names win when both are set; every old `PI_POCKET_*` name still works.
- **New extension surfaces.** `host.sandbox`, `host.ledger` and `host.endpoints` are available when their modules are on, and `web.settingSet(name)` tells whether the owner chose a value.
- **Profile edit style.** Profiles accept `editStyle: "exact" | "anchored" | null`; an explicit anchored-edit module setting still wins.

## [0.30.0](https://github.com/T-Crypt/hadal/releases/tag/v0.30.0) - 2026-12-12

HADAL 0.30.0: folder locks, npm install, and JSON runs.

### New

- **Folder locks.** The owner locks a folder from the session list's Folders tab and chooses which models may see it:
  local models only, local and Claude, local and US cloud models, or a custom set of US companies. A session working
  in the folder is sealed to that policy, its subagents too, and the seal lasts after an unlock. Other sessions see
  the folder as empty. A lock can name a copy on an SSH host, where a command asks a person first. See
  [docs/folder-locks.md](docs/folder-locks.md).
- **`hadal run --json`.** One JSON object per line for the run, steps, tool calls and results, retries, limits,
  approvals, usage, the answer, and the outcome. Human output is unchanged without the flag.
- **Prompt names the session model.** The prompt includes the session model and whether it reads images.
- **Extension gallery index.** The gallery reads a first-party index with tested examples pinned by commit, size,
  and SHA-256.
- **Release and project hygiene.** Dependabot, CodeQL, issue and pull request templates, a release checklist, and a
  rebuilt README and docs site.

## [0.29.0](https://github.com/T-Crypt/hadal/releases/tag/v0.29.0) - 2026-11-17

HADAL 0.29.0: a terminal client, named provider accounts, and a roadmap.

### New

- **A terminal client.** `hadal cli` joins a session from this machine's terminal, draws the run as it arrives, and
  answers approvals with a `y` or `n`. `hadal run -p "text"` sends one message and exits 0, or 1 after a failed run.
- **One session, both clients.** A session the terminal made shows a `terminal` chip in the browser's list, and opens
  at `/s/<id>`. The run lives on the server: Ctrl+C detaches, a restart reconnects, and nothing that happened
  meanwhile is lost.
- **Named provider accounts.** Named sign-ins to switch between provider accounts.

### Fixed

- **`hadal run` waited forever** when a run failed before writing an answer. It now exits 1 at the run's end, after
  any retry or limit wait.
- **A server started with `--leave` died when its terminal closed.** It now runs detached, logs to `cli-server.log`
  in the data folder, and outlives the terminal.

### For theme and extension authors

- **`client` on a session.** A row of `GET /api/sessions` can carry `client: "terminal"` when the terminal made it;
  earlier rows and browser sessions leave it out, so treat a missing value as a browser session.
