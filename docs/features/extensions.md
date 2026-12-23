# HADAL features: Extending and automating

Drop-in modules, the gallery, commands, and live editing.

## Built-in modules

HADAL's own features are extensions on Pi Durable. The owner turns them on in **Menu → Extensions**.

| Group    | Modules                                                                                                   |
| -------- | --------------------------------------------------------------------------------------------------------- |
| Sessions | `subagents`, `agent-teams`, `routers`, `schedules`, `goals`, `triggers`, `memory`, `session-tags`, `todo` |
| Context  | `prompt`, `pruner`, `read-economy`, `read-first`, `tool-search`, `today`                                  |
| Calls    | `loop-guard`, `tool-repair`, `bash-timeout`, `quiet-shell`, `anchored-edit`, `sandbox`                    |
| Work     | `artifacts`, `design`, `diagrams`, `codemode`, `browser`, `hosts`, `background`, `ask`, `ask-someone`     |
| App      | `gallery`, `updates`, `guard`, `plan`, `pip`, `anthropic-subscription`                                    |
| Tools    | `mcp`, `lsp`                                                                                              |

## Extensions' commands

- A module can add commands to the message box (`/clock-zone Europe/Berlin`), which do something without asking HADAL: show a status, change a setting.
- They show in the suggestions with the app's own, after them.
- A prompt template of the same name wins.
- What one gives back is a notice for you alone, or a card of plain text in the conversation for everyone there, which HADAL never sees and which does not change whom HADAL works for.
- Find in session and export include it.
- A conversation command is for whoever may steer (whoever drives, while people take turns).
- A global one is the owner's, also while someone else drives.
- Viewers get none.
- Each run is a durable task: sending the same text again after a lost reply gets the first run's result, a restart never runs one again, and Running now shows and stops it.
- See [Writing extensions](../extensions/commands.md).

## A person's role and the page's scroll, for extensions

- Since 0.27.0, two experimental members.
- `host.roleOf(personId)` gives a person's role (`owner`, `guest`, or `viewer`), or `undefined` for an id that is not a person here.
- It reads the role that core already uses, so a module that guards owner-only things can ask whether HADAL works for the owner (`host.requesterOf` gives the id).
- The snapshot of `host.browser` has a `scroll` field, `{ y, viewport, height }` in CSS pixels, the same numbers that HADAL's `browser` tool shows as "scrolled 0 of 800px".
- See [Writing extensions](../extensions/host.md).

## Live editing

- No build step.
- Edit a file in `web/` and every open browser reloads.
- Edit a file in `src/server/extensions/` and it is reinstalled into the running server (a running tool call finishes on the old code).
- For core server changes, use **Restart server** in the menu: running work resumes after the restart.

## Codemode

- On by default, like `"+codemode"` in HADAL's `defaultTools`.
- The `codemode` tool runs JavaScript the agent writes in a QuickJS sandbox with no Node, files, network, or timers.
- Its only capability is calling the agent's other tools as `tools.<name>(args)`.
- Use it to batch independent calls, chain them, or filter large output before it reaches the model.
- Each call a script makes goes through the same checks and hooks as a direct call, so Lancet Guard judges it and can ask for approval.
- `store()` and `load()` keep values per conversation.
- Its card shows the script, each call it made, and the output.
- Since 0.28.0, Codemode has a **Mode** setting in Menu → Extensions, for the owner and all sessions, as HADAL's `codemode.mode`.
- **On** (the default) changes nothing.
- **Only** declares only `codemode`, `tool_search`, `artifact`, `ask`, and `memory` (the cards of the last 3 need a direct call).
- HADAL calls every other tool only from scripts (except a drop-in tool whose `callers` names `"model"`), also the tools of a module that is turned on later, and a tool that a session loaded before.
- The codemode section of the prompt lists each of these tools with its description and parameters, up to 3,000 tokens (HADAL's default `codemode.inlineBudget`), and then the names of the others.
- Tools that wait for `tool_search` still wait, and a tool that it loads goes through codemode.
- A subagent that gets one of these tools also gets `codemode`.
- One limit: a subagent started in On mode with a list of tools without `codemode` cannot call a tool in Only mode, because the setting cannot see each session's list.

## Sandbox mode

- The built-in Sandbox module is on by default and wraps local shell and codemode commands in bubblewrap on Linux.
  See [docs/sandbox.md](../sandbox.md) for the exact mounts, flags, and limits.
- Its **Mode** setting has `read-only`, `workspace-write` (the default), and `full-access`; **Allow network in
  restricted modes** is off by default.
- `workspace-write` makes the session folder and a private temp (`TMPDIR` under `/tmp`) writable, leaves the rest of
  the filesystem readable and read-only, and turns the network off unless Allow network is on. `read-only` allows
  reads and no filesystem writes, with the network off by default. `full-access` uses no bubblewrap and allows the
  network.
- It covers the `bash` tool, `!` and `!!` commands, **Done when** checks, background tasks, and codemode scripts that
  call tools running shell commands. File tools and drop-in module code are not sandboxed; folder locks still guard
  the file tools and compose with the sandbox. Commands on SSH hosts and SSH-host workspaces run elsewhere and are
  not wrapped.
- Turning the module off restores the previous behavior with no sandbox and no warning. Without bubblewrap
  installed, a restricted mode warns in the log and to the owner, then runs commands unsandboxed rather than breaking
  them; folder-lock refusals still win.
- An owner turns it off and on in Menu → Extensions, and changes apply to the next command.
- Since 0.30.0.

## Anchored edits

- The built-in **Anchored edits** module is on by default. Its **Edit style** setting is `exact` by default, which
  leaves `read` and `edit` unchanged.
- With `anchored`, `read` shows `LINE#HASH|TEXT` and `edit` takes `{ line, hash, replacement }` entries. See
  [Tools](tools.md#anchored-edits) for the format, checks, and failure messages.
- A model profile's `editStyle` can select `anchored` or `exact` for its sessions when the module setting is not
  explicitly set; the module's **Edit style** setting remains the explicit owner override, and other modules can read
  the module setting through the module's service (`web.use("anchored-edit")`, `{ style() }`). Changes apply to the
  next tool resolution or call without a restart.
- Turning the module off removes its read and edit wraps and restores exact text editing.

## Questions from extensions

- An extension can ask the person HADAL works for on a card, as an approval asks: a sign-in, a one-time code, a key, or "solve the CAPTCHA, then tap Done".
- Only that person can fill it in (the owner, when nobody is known).
- Anyone who can steer can **Decline**.
- What is typed goes to the extension, never to HADAL, into the transcript, or to the other people here, and the call's line says **Answered** or **Declined** by whom.
- A notification goes to that person alone, and opens the session: the fields are filled in in the app.
- Extensions can also hide values (they show as `[label]` in command output, tool results, and in a message to HADAL that someone pasted one into), give commands environment variables, and use the session's browser page.
- Since 0.22.0 ([docs/extensions/people-values.md](../extensions/people-values.md)).

## Docs for agents

- HADAL's system prompt says where HADAL's documentation is ([index.md](../index.md)), to read when someone asks about HADAL itself: changing how HADAL works without code, writing extensions (with tested examples), and changing HADAL's code while it runs, checked first on a throwaway copy (`node test/serve.ts`).

## Drop-in extensions

- Put your own extension module (a `.ts` file that default-exports `(host, web) => Extension`, or a list, or nothing) in `~/.hadal/extensions/`.
- It shows in the Extensions sheet, stays off until the owner turns it on, can import HADAL's packages (Pi Durable, pi-ai, Pi's MCP client pi-mcp, and the rest) as the built-in modules do, and reloads when edited.
- One that would take the name of a built-in extension or tool, or of another drop-in's, is not loaded, and the sheet says why: installing it would replace that one.

## Extensions in the app

- A module can add to the app itself, without changes to HADAL's code: routes on the server, commands for the message box, and a browser module with buttons on the rail, pages in the conversation's place (as the subagents board shows), panels beside the conversation (where the Browser and Files panels dock, with a button in the top bar and the places), items in the status line under the message box (with a short form a narrow line takes), sheets, rows in the menu, and launcher actions, which work without asking HADAL.
- A dashboard of a provider's usage, the server's load, or a machine's power and temperature, say: the route asks the service with a key that stays on the server, and the page shows what it says, live with the module's events.
- It is the owner's alone unless the module opens it to people who can steer, or to everyone who sees every session.
- Someone invited to one session never gets it.
- A module can also show **public pages** to anyone with one of its links, with no sign-in (`/l/<token>`, since 0.22.0): each link closes at its time (30 days at most) or after the answers it takes, the page runs in a sandbox with no script, so whoever opens it while signed in lends it nothing, and Extensions says which modules have them ([docs/extensions/public-pages.md](../extensions/public-pages.md)).
- Turning the module off takes away what it added, its pages included.
- An edit swaps the routes, and an edit to the browser module's files has tabs load it again.
- One that fails tells the owner why in a notice and in the Extensions sheet, and the rest of the app goes on.
- A tab opened with `?noext=1` loads none of their browser parts (safe mode), to turn off one that breaks the app.
- [docs/extensions.md](../extensions/app.md) says how, with an example: a page with the server's load, memory, and uptime.

## Extension workspace APIs (0.16.0)

- A page can save its own durable catalog with request-lifetime document commits, or use a source-bound route to start linked sessions as the person who clicked Run.
- Current source access, turn, plan, spend, team, and model checks apply.
- Explicit thinking choices are not silently lowered.
- Human history can open authorized sessions through `pocket.openConversation`.
- Extensions can read the running server's package version through `host.pocketVersion` or browser `pocket.pocketVersion`, without an updater or restart control.
- The extension API level remains 1.

## Extensions hub

- Menu → **Extensions** opens **Discover**, **Installed**, and **Updates**, as tabs in the sheet's head, for the owner while the gallery is on.
- Wide screens show the list and the selected entry side by side.
- Phones show one at a time, with Back returning to the filtered list.
- The list is in sections: **Extensions** as dense rows divided by hairlines (a small mark, the name and its maker, one line about it, and up to three facts of what it reaches or adds, such as `openrouter.ai`, `a key`, `sees turns`, or `2 tools`), and **Themes** as cards, each a tiny desktop drawn in the theme's own colors with its color dots (since 0.27.0).
- Filters narrow Discover to **Extensions** or **Themes**, and to those with **Tools for HADAL**, a part **In the app**, or ones that **Change HADAL** (hooks, prompt sections, wraps).
- **Installed** (also tap "guard" in the status line) lists the **Built in** modules first, open, with how many are on.
- Your **Extensions** (from the gallery and your own drop-ins), each with how it stands now: **On**, **Off**, **Did not load** (with the error under it), **Off in this tab** (its browser part failed here), **Edited since install**, or **Revoked**.
- Your **Themes** (from the gallery, and your own, marked **Yours**, which open Appearance).
- A module's row shows its tools, the routes, commands, and browser module it adds to the app, and any load error, in this browser too.
- The owner can turn Artifacts, Design, Browser, Subagents, Scheduled messages, Auto-archive, MCP, LSP diagnostics, Anchored edits, Sandbox, Done when, Plan mode, Codemode, Memory, Lantern, Triggers, Extension gallery, HADAL updates, Agent Teams, Session tags, Lancet Guard, or a drop-in off and on, or reload one.
- The change applies to every session at once, stays after restarts (`disabledExtensions` and `enabledExtensions` in `~/.hadal/config.json`), and everyone in a session sees who changed what.
- Turning Lancet Guard off first shows a warning card with **Keep it on** and **Turn off**.
- Only **Turn off** applies the change.
- This leaves HADAL's own setting (`~/.pi/lancet-guard.json`) alone.
- Under Lantern, the owner picks when Lantern compacts its context.
- The system prompt cannot be turned off.

## MCP servers

- The built-in MCP module is on by default. It reads `mcp-servers.json` in the data folder (`{ "mcpServers": { ... } }`): stdio servers with `command`, `args`, `env`, `cwd`, and Streamable HTTP servers with `url` and `headers`. When that file is absent, the module reads its JSON from the **MCP servers (JSON)** setting instead.
- Entries are validated with `@earendil-works/pi-mcp`'s validator. An invalid entry is skipped with a warning that names the server; tokens, headers, and environment values are never logged.
- The setting is a secret: its JSON stays on the server, and the sheet shows only whether it is set.
- Each server's tools are deferred, named `mcp__<server>__<tool>`, and grouped in the server's codemode namespace. Their schemas come from the live server list, refreshed on connect, on `notifications/tools/list_changed`, after a reconnect, and when the config changes.
- Calls are normal extension tool calls, so hooks, Lancet Guard, and approvals apply. A server that is unavailable keeps its last tools; a call fails with the server's name, and the module reconnects with backoff. A server entry's optional `timeout` (seconds) bounds connect and each request. Turning the module off, or removing or changing a server, stops its processes.
- Since 0.30.0.

## LSP diagnostics

- The built-in LSP module is on by default and gives HADAL the `lsp_diagnostics` tool for a file: syntax and type errors with line and column after an edit.
- Configure stdio language servers in `lsp-servers.json` in the data folder (`{ "servers": { "name": { "command": "...", "args": ["--stdio"], "extensions": [".ts"], "languageId": "typescript" } } }`), or in the **LSP servers (JSON)** setting when the file is absent. Optional fields: `rootMarkers`, `cwd`, `env`, and `timeout` (seconds, default 10). The setting is a secret.
- Files map by extension, and a server starts in the nearest folder with one of its `rootMarkers` (or the file's folder). The matching server starts on first use and stays open between checks; a config change or turning the module off stops it. A server that does not answer in time, or a file type with no configured server, returns a clear message instead of a failure.
- The report lists at most 40 diagnostics, each message up to 300 characters, and skips files over 2,000,000 bytes.
- Since 0.30.0.

## Extension settings

- A module can declare settings (on or off, text, a number, a choice, or a secret such as an API key).
- The owner changes them in Menu → Extensions under the module, with **Save settings**, and **Default** or **Clear** to put one back.
- A secret's value never leaves the server: the sheet shows only that it is set.
- Modules can also listen to what happens in the app (sessions made, renamed, and archived, messages, runs) and offer services to each other.
- Extensions says which ones offer a service.
- Since 0.22.0 ([docs/extensions/services-settings.md](../extensions/services-settings.md)).

## Extension gallery

- Menu → Extensions → **Discover** (or **Find extensions** in the launcher) lists drop-ins other people wrote, from the index HADAL ships, which the owner can change in Discover: search them by name, words, and tags.
- Entries for a newer HADAL are hidden.
- Each row has a quiet **Install**, which installs it turned off.
- An entry (since 0.27.0) says **What it can reach** in plain sentences, each marked with where it comes from: **In its code** (from the scan below: "Talks to openrouter.ai", "Uses your openrouter key, from Pi", "Runs git and gh", "Uses files it writes"), **Declared** (the hooks it sees with, such as "Sees tool calls, before they run", and changes to HADAL's instructions or tools), and **Always** (it runs in the server with your rights, in every session, where Lancet Guard does not see its code), then what the scan found nothing for.
- The scan reads the code's text, so the code can reach more than it finds: the entry says so, and nothing claims an extension stays inside.
- When the installed files were edited since install, the entry and the question say that the summary is the pinned version's, not what runs.
- **What it adds** shows its tools and commands as code, and what it puts in the app.
- Technical information is folded below.
- **Install and turn on** asks one question over the sheet: what it reaches, and that the scan reads text so the code can reach more, with **Cancel**, **Install turned off**, and **Install and turn on** (Cancel has the focus, Escape closes only the question, and the question stays until it is installed and on).
- **Install turned off** installs it without asking, and an installed one that is off has **Turn on**, which asks the same question.
- Before turning it on, read its source with **View source**, or install it off and **Ask HADAL to review**.
- A theme's entry shows its picture in its own colors (dark and light side by side when it has both), what it changes from its files (its colors, a layout of its own, its fonts, its images), its palette with the values, and **Use it in this browser** and **Open Appearance** once installed.
- In **Updates**, a row says what an update adds to what the extension declares ("Declares more: sees tool results; 2 new tools", or "Declares nothing new") before its review.
- Its code's changes are in the review's diff.
- In Installed, a tap on a row opens its settings and details, and turning a drop-in on asks in its row.
- An entry shows who wrote it, where its code is (a GitHub repository at a pinned commit), its files, and what it declares: its tools (and which only read), hooks, prompt sections, wraps, routes, and browser module, and who can reach them.
- **Install** downloads its files over https from that commit, checks each against the SHA-256 the index pins (one that differs installs nothing), and puts them in the extensions folder, off, as every drop-in starts.
- Before turning it on, read its whole source in the gallery, or **Ask HADAL to review**: a new session in the extensions folder, in plan mode, where HADAL audits what the code reads (`config.json`, sign-ins, other secrets), the addresses it calls, the processes it starts, what its browser module does, and whether it does what it declares.
- Updates are never automatic: the **Updates** tab lists available updates with a **Review update** button, and the review shows what changes, as a diff of every file and of what it declares, before you apply it.
- When the index revokes the version you have, the gallery and Extensions say why and offer to turn it off, and a notice says so while it is on.
- **Uninstall** removes its files (where each came from is kept in `<name>.gallery.json` beside it).
- **Share…** on one of your own drop-ins in Extensions checks that it stands on its own (its files named after it, importing only HADAL's packages and its own files), drafts its index entry (the description from its doc comment, each file's SHA-256, what it declares while it is on), asks where its files are on GitHub (the repository and commit you put them in, tags, your GitHub name), and, once the entry would pass the index's checks, opens GitHub's page for a pull request to the index with the entry filled in.
- HADAL itself makes no GitHub calls.
- [docs/extensions.md](../extensions/publishing.md) says how to publish.
- The owner's alone.
- Turned off in Extensions, it reads nothing.
- It lists themes too, with a **Theme** tag and filter: **Install** checks a theme's pinned files and its CSS before it goes into `themes/`, and puts it in Appearance's list without applying it.
- **Update** shows a diff.
- **Remove** moves it to `themes/.removed/`.
- **Share…** in Appearance drafts an entry for one of your own themes ([themes.md](../extensions/themes.md#themes-in-the-gallery)).
- **What an entry reaches.** `GET /api/x/gallery/reach` (the owner's, like the other gallery routes) answers `{ entries: { [name]: … } }` for every entry of the index read now, each with the entry's `pin` so the app matches a result to the exact files it shows, so the app can show what each one can reach before it is installed.
- An extension gives `{ kind: "extension", commit, scanned: { network, keys, programs, files } }`.
- `network`: short words for the hosts its address literals name (`localhost`, standards' namespaces, `example.*`, and repository pages left out). It says `addresses it builds at run time` when it calls `fetch(`, `new WebSocket(`, or `http.request` with no host in its code, gives one of them a `net`, `tls`, or `dgram` connection, or builds an address beside hosts it names.
- `keys`: the keys it reads (`openrouter key from HADAL`, an environment variable whose name has `KEY`, `TOKEN`, or `SECRET`, `Pi's auth.json`).
- `programs`: the programs it starts. It says `programs it names at run time` when it imports `child_process` but names none, or loads code the scan cannot read: `eval`, `new Function`, `getBuiltinModule`, `process.binding` or `dlopen`, `import()` or `require()` of a name it builds, or a `.node` file.
- `files`: the files it writes (`files it writes`, paths under `~/.pi/agent/`, or `your home folder`).
- The scan is by literal patterns on the code with its comments taken out: it tells what the code says, not what it does.
- A theme gives `{ kind: "theme", commit, palette: { colors, colorsLight } }` from its `colors.toml` and `colors-light.toml` (`null` for one it lacks).
- An entry that cannot be read (a download fails, or a file differs from the size or SHA-256 the index pins) gives `{ kind, commit, error }` and fails no other entry.
- Only the code files (`.ts`, `.js`, `.mjs`, `.cjs`) and the two palette files are read: from the installed copy when the entry is installed at the same commit and each file is as pinned, otherwise downloaded from the pinned commit with the checks every download has.
- Results are kept in `gallery/reach.json` in the data folder, by entry, commit, and pinned files, so the next answer downloads nothing for them.
- Entries that fail are tried again, and three are read at a time.

## Updates

- Menu → **Update HADAL** (or the launcher) shows the running version, the newest release with its notes, and **Update to … and restart**.
- A notice says once when a new version is out.
- The owner's alone.
- Under the version, the sheet shows the checkout's branch and commit, **installed with npm (global)**, **installed with npm (local)**, or **run with npx**.
- For npm installs, HADAL asks the npm registry's `latest` tag for the newest published version 2 minutes after the server starts and every 6 hours after, and GitHub for that version's release notes (`HADAL_UPDATES_REPO` names another repository).
- A git checkout asks GitHub for the newest release (or the repository's version tags, without notes) and downloads its commit into the checkout under a ref of its own, `refs/pocket-update/target`.
- An update from a git checkout needs a checkout that the server's user can write, run by the launcher (`npm start`), with no changes that are not committed and no commits the release lacks, and a Node.js the release runs on.
- The sheet says which of these stands in the way, and an ignored file of yours where the release has a file stops it too.
- It installs the release's packages beside the checkout first (`npm ci` in `.pocket-update/staging/`, only when the lock file names other packages), stops loading edited files, puts the packages in place, moves the branch forward to the release's commit (a detached checkout moves detached), and restarts.
- **A global npm install** updates from the app too, when the server's user can write the folder that holds the package and the launcher runs the server: HADAL installs the exact published version into a staging folder beside the package, swaps it in place of the running copy, and restarts, with the copy before kept next to it.
- If the machine stops at the very moment of the swap, `hadal` may not start: `npm install -g @tcrypt/hadal` puts it back.
- A **local** npm install (in a project's `node_modules`) and a copy **run with npx** do not update from the app: the sheet lists what stands in the way, with the server's hint of what to run instead (`npm install @tcrypt/hadal@latest` in the project, or `npx @tcrypt/hadal@latest`), and the update button stays off.
- The owner runs the command and restarts.
- Running work continues through a restart, but a tool call the restart cuts off comes back as interrupted, and the sheet says when HADAL works.
- When the new version does not start, the launcher puts the files before back and starts that (a git checkout puts the commit and packages back; a global npm install swaps the kept copy back, with no network), and the sheet and a notice say what happened.
- After the next look the sheet offers that version again, for the owner to try again.
- A release whose notes have a `[!WARNING]` or `[!CAUTION]` alert needs a tick that you read it, and is not undone by itself, since it may change data one way.
- Does a release whose notes HADAL could not read because GitHub did not answer (the registry or the tag gave the version, with no notes), since they may have such an alert: read them on GitHub.
- Under Menu → Extensions → Installed → **HADAL updates**: **Look for new versions** (on), **Install new versions by themselves** (off), and **Beta updates** (off).
- **Beta updates** (since 0.27.0) also offers pre-releases, tagged `vX.Y.Z-beta.N` (GitHub releases marked as pre-release; npm's `beta` dist-tag): a git checkout takes the highest version among GitHub's non-draft releases (or the beta tags, when GitHub does not answer), and an npm install the newer of the `latest` and `beta` dist-tags.
- A beta is marked **Beta** in the sheet, the menu hint, and the notice, and its caution says that it may have bugs.
- With the setting off nothing changes: only stable releases are offered, a beta is never offered, and a running beta still gets the next stable release (`0.27.0` is newer than `0.27.0-beta.N`, and `0.27.0-beta.2` is newer than `0.27.0-beta.1`) but never an older one.
- Turning it off drops a beta found before.
- An install by itself also takes a beta, when both settings are on.
- A server from before 0.27.0 needs a restart (menu → Restart server) for the setting to work.
- An install by itself waits until no session has worked for 10 minutes, and again after its packages install.
- It never takes a release with a warning or without notes, or one that failed before (did not start, or did not install).
- A launcher started before this feature restarts but does not go back, and cannot update a global npm install at all (the sheet says so): quit HADAL and start it again once.
