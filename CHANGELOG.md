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
