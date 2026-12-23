# HADAL's documentation

These pages cover using HADAL, extending it, and changing its code. HADAL's system prompt gives their full paths. The links here are relative to this folder.

## Where things are

- **The code** is in the folder above this one (`web/`, `src/`, `docs/`, `test/`). It runs directly from these files: there is no build.
- **The data** is in `~/.hadal/`, or in `HADAL_DIR`. The launcher shows it as **Data**.
    - `config.json` has the people, roles, tokens, invites, and settings.
    - `hadal.sqlite` has all sessions.
    - `extensions/` has the owner's drop-in extensions.
    - `themes/` has the owner's themes.
    - Change the data through the app, never in these files: the server keeps them in memory, and writes over them. There are three exceptions: `extensions/`, where drop-ins go ([extensions.md](extensions.md)), `themes/`, where themes go ([extensions/themes.md](extensions/themes.md)), and `harness.yaml`, the canonical harness config ([harness-config.md](harness-config.md)), which the owner or a bridge writes and HADAL rereads on next use.
- **HADAL's own files** are in `~/.pi/agent/`: sign-ins, models, settings, `AGENTS.md`, skills, and prompt templates. HADAL uses them as HADAL does. It only reads HADAL's sessions (`sessions/`), so that the owner can continue one here.

## Pick the lightest change

Each step goes further than the step before it, and needs more care. Use the first one that does the job.

| To change                                                             | Use                                                                         | Read                                         |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------- |
| How HADAL works in one session                                        | The session's instructions (Menu → Instructions for HADAL)                  | [customizing.md](customizing.md)             |
| How HADAL works in a project, or everywhere                           | An `AGENTS.md` in the project, or HADAL's own in `~/.pi/agent/`             | [customizing.md](customizing.md)             |
| A procedure that HADAL follows on request                             | A skill, or a prompt template: both become slash commands                   | [customizing.md](customizing.md)             |
| What HADAL can do: a new tool, a rule in its prompt, a check on calls | A drop-in extension in `~/.hadal/extensions/`, which the owner turns on     | [extensions.md](extensions.md)               |
| What the app shows: a page, a rail button, a route of your own        | The same drop-in, with a web part                                           | [extensions/app.md](extensions/app.md)       |
| How the app looks and is laid out                                     | A theme: a folder of CSS in `~/.hadal/themes/`, from Appearance → Duplicate | [extensions/themes.md](extensions/themes.md) |
| HADAL itself: its screens, its server, a built-in extension           | Its code, while it runs                                                     | [self-editing.md](self-editing.md)           |

A drop-in extension stays when HADAL updates, and the owner can turn it off in the app. A change to HADAL's code is for each person who uses this copy, and can break it for all of them.

## The documents

- [quick-start.md](quick-start.md): install, first start, a provider, and the first session.
- [phone.md](phone.md): the home-screen app, one-hand controls, notifications, dictation, and sharing.
- [running.md](running.md): remote access modes, updates, and backups.
- [features.md](features.md): what HADAL does, in short bullets, with a page per area:
    - [features/sessions.md](features/sessions.md): sessions, runs, memory, roles, and people.
    - [features/app.md](features/app.md): themes, layout, the sidebar, the launcher, and the menu.
    - [features/conversation.md](features/conversation.md): messages, replies, dictation, uploads, and the phone.
    - [features/files.md](features/files.md): files, Changes, the browser, artifacts, and Design.
    - [features/tools.md](features/tools.md): shell commands, background tasks, hosts, watches, and spend.
    - [features/models.md](features/models.md): providers, context, and local inference.
    - [features/agents.md](features/agents.md): subagents, Agent Teams, routers, and Lantern.
    - [features/extensions.md](features/extensions.md): drop-ins, the gallery, commands, and live editing.
- [performance.md](performance.md): the measured numbers, and how to measure a change.
- [conformance.md](conformance.md): the tool-call conformance suite: 40 scripted calls, scoring, JSON output, and the role threshold before a model gets a role.
- [profiles.md](profiles.md): model profiles by architecture: detection from local engine metadata, owner overrides in `profiles/*.json`, each knob and its default, and the conformance role threshold.
- [ledger.md](ledger.md): the run ledger and metabolism review: what is recorded, privacy and bounds, CLI and owner-only routes, proposals, approval boundaries, and weekly metrics.
- [harness-config.md](harness-config.md): the canonical `harness.yaml`: roles, skills, MCP servers, permissions and policies, the `hadal harness` CLI, exporters for the other harnesses, and how HADAL's MCP runtime merges it with `mcp-servers.json`.
- [endpoints.md](endpoints.md): the endpoint registry: `endpoints.json`, key references and masking, health, discovery, fair queues, cache preference, provider registration, Berth and ModelHelm delegation, routes, and CLI.
- [customizing.md](customizing.md): how to change how HADAL works, without code.
- [extensions.md](extensions.md): how to write extensions: tools, prompt sections, hooks, and pages, buttons, and routes in the app. It is an index: read it, then the guides in [extensions/](extensions/) that your task needs.
    - The members of `host`, `web`, and `pocket` are in [extensions/reference/](extensions/reference/host.md).
    - The exact types are in [types/hadal.d.ts](../types/hadal.d.ts).
    - Working examples are in [examples/](examples/).
- [extensions/themes.md](extensions/themes.md): how to make a theme, which changes how the app looks and is laid out. Every token and part is in [extensions/reference/theme-surface.md](extensions/reference/theme-surface.md).
- [extensions/policies/](extensions/policies/index.md): the rules for extensions and changes to HADAL: what belongs in core, the public API and how it changes, the security model for authors, and the gallery's review.
- [self-editing.md](self-editing.md): how to change HADAL's code while it runs, check the change, and undo a change that breaks it.
- [embedders.md](embedders.md): the app bridge, for an embedder (an app that shows HADAL inside itself, such as an Electron or Tauri wrapper): `/api/pocket/info`, `window.pocketHost`, and notifications without Web Push.
- [cli.md](cli.md): `hadal cli` and `hadal run`, the terminal as a tab in a session: how it connects, what it draws, and its exit codes.
- [acp.md](acp.md): `hadal acp`, the Agent Client Protocol adapter for Zed, JetBrains, and Neovim: methods, streaming, approvals, setup, and limits.
- [docker.md](docker.md): running HADAL in a container, with extensions, themes, HADAL's folder, and the workspace mounted from the host.
- [systemd.md](systemd.md): running HADAL as a systemd service, with a template unit whose instance name is the access mode.
- [map.md](map.md): where each part of the code is, and how to add the usual things.
- [architecture.md](architecture.md): how the parts depend on each other, and the orders that they need.
- [../notes/RESEARCH.md](../notes/RESEARCH.md): the 2026-10-11 survey of what other harnesses do with context on local models, with measurements. The implemented results are in [performance.md](performance.md).
- [ROADMAP.md](ROADMAP.md): where HADAL goes, with the metric each change must move, the research leads it draws on, and the 2026-12-23 aether-harness decision.
- [releases.md](releases.md): the biweekly stable release every other Friday, the betas on the cycle, patch fixes, tag signing, npm provenance, archived docs versions, and how to run a beta.
- [release-notes.md](release-notes.md): how to write the notes of a release.
- [../SECURITY.md](../SECURITY.md): what HADAL protects, and what it does not.

The same pages are also rendered as a searchable site by `docs-site/` (Starlight): `cd docs-site && npm run dev`.

## Before you change anything

- **Ask first.** A change to HADAL reaches each person who uses it, at once. Say what you will change and why. Then wait for a yes, unless the person asked for exactly that change.
- **Do not test on the live data.** Check a change on a copy of HADAL with its own data folder ([self-editing.md](self-editing.md#check-it-on-a-copy)), not on the server that people use.
- **Do not restart while your own tool call runs**, and do not restart without asking. Tell the person to use Menu → Restart server.
