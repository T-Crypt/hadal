# HADAL features

HADAL runs one session across a browser, a phone, and a terminal. This page lists what it does in short bullets.
Each section links to the full page. For setup, read [Quick start](quick-start.md).

## Sessions and people

- Every model call, tool call, queued message, and subagent is durable; a restart resumes the run.
- A cut-off tool call reruns when safe, or HADAL is told it was interrupted.
- Steer, queue, or interrupt a message while HADAL works; Stop holds the queue.
- Fork at any reply, edit and resend a message, or start a new context with a handoff note.
- Plan mode, schedules, goals, and a done-when check keep work moving.
- Memory keeps project lessons across sessions; HADAL proposes changes and the owner approves them.
- Sessions get titles, prompt templates, skills, project trust, tags, and find.
- Work in a folder, a git branch, or a worktree; continue a terminal session in the app.
- Invite people to watch or steer, set roles, take turns, and see presence.
- Push notifications and a home-screen app; export any session as Markdown.

[Read more: sessions and people](features/sessions.md).

## Appearance and navigation

- Themes and Omarchy colors, fonts, density, width, motion, and tiling.
- A priority session list with Needs you, Ready to read, Working, and Quiet.
- Peek tiles show other sessions' live work; tabs switch sessions.
- A launcher for sessions, actions, and themes, plus a menu and keyboard shortcuts.
- Phone layouts use thumb-sized controls, swipes, and bottom sheets.

[Read more: appearance and navigation](features/app.md).

## The conversation

- Replies stream as prose, with a timeline for thinking, tool calls, diffs, and approvals.
- Reply to a passage, dictate, keep drafts, search sent messages, and fold long pastes.
- Upload files and images; rich replies include code, tables, diagrams, and math.
- Share links, text, or screenshots from other apps on Android.

[Read more: the conversation](features/conversation.md).

## Files, browser, and artifacts

- Open local paths and diffs in a file viewer with syntax colors.
- Files and Changes panels show the session's folder and uncommitted changes.
- A per-session Chromium page for HADAL and people, with console and screenshots.
- Versioned HTML, Markdown, and SVG artifacts run in a sandbox.
- Design mode adds a canvas for prototypes, screens, and slide decks.

[Read more: files, browser, and artifacts](features/files.md).

## Tools and workspace

- `@` mentions files; `!` runs a shell command the next message can see.
- Sandbox mode wraps local shell and codemode commands in bubblewrap: read-only, workspace-write (default), or full access, with the network off by default.
- Anchored edits is an optional edit style: `read` shows line hashes and `edit` replaces a line by its text, 12-character hash, and replacement, with a JS/TS syntax check before writing. Exact text remains the default.
- Background tasks run detached, keep logs, and stop cleanly across a restart.
- SSH hosts run `bash`, `read`, `write`, and `edit` on another machine.
- Running now shows work, schedules, and background commands.
- Pull request watches, repository watches, and webhooks bring outside events into a session.
- Spend limits stop work; folder locks seal a session to approved model origins.
- Lancet Guard, when on, checks risky calls and asks before they run.

[Read more: tools and workspace](features/tools.md).

## Models, context, and agents

- Any OpenAI-compatible endpoint, local or cloud, with a model and thinking level per session.
- Requests queue per model, so sessions on the same model share one load.
- Tool search keeps a new session's prompt lean.
- Provider limit waits and a prompt cache keeper keep runs going.
- Subagents, background subagents, and Agent Teams work in their own conversations; `team read` reads a bounded slice of a linked worker's finished answer and flags output-limit replies.
- Routers run a task through stages you configure, such as plan, implement, review, fix, and ship.
- Lantern is an assistant for sessions and GitHub watches.

[Read more: models and context](features/models.md). [Read more: agents](features/agents.md).

## Extending HADAL

- Built-in modules cover sessions, context, calls, work, and the app.
- Drop-in modules add tools, prompt sections, hooks, routes, pages, and commands.
- The Extensions hub has Discover, Installed, and Updates.
- The gallery pins files to a commit and checks SHA-256; updates show a diff.
- Extension settings include secrets; commands run without HADAL.
- Codemode runs JavaScript in a QuickJS sandbox.
- Design mode and live editing are built in.

[Read more: extending HADAL](features/extensions.md).

## Limitations

- Pi Durable is experimental, and its API can change between releases. Versions are pinned in `package.json`.
- Only one server process can use the database at a time.
- Forks are separate sessions; there is no branch tree to switch between inside one session.
- HADAL's own extensions are not supported: HADAL runs its own extensions on Pi Durable, and drop-ins from
  `~/.hadal/extensions/`. HADAL's prompt templates work as slash commands.
- A git worktree keeps a session's files apart; it is not a sandbox. File tools and drop-in code run as the server user; sandbox mode limits shell and codemode commands only.
- Artifacts run in an opaque-origin sandbox, so `localStorage` and cookies are unavailable inside them. In the
  viewer, they can save up to 16 KB of state for each person through the app instead.
- The browser needs Chromium, Chrome, Brave, or Edge on the server. Its pages live in memory: a restart opens each
  one again at its last address, but not what was typed into it. Each session's cookies are its own and last until
  the page closes. A browser installed as a snap (Ubuntu's Chromium) is used only when there is no other; it cannot
  open files outside your home folder. The list of servers running on the machine is Linux-only. Tested on Linux
  and macOS; not yet on Windows.
