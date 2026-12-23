# HADAL features: Tools, hosts, and workspace

Commands, background work, remote hosts, watches, and spend.

## Mention files

- Type `@` in the message box to pick a file or folder from the session's folder: `@` alone lists its top, `@src/` a folder's own files, and anything else matches across the whole folder (`@srvapp` finds `src/server/app.ts`).
- Tab or Enter (or a tap) puts the path in, and a folder opens to its files.
- HADAL gets the message as written, `@src/server/app.ts` and all, and reads what it names.
- Tap **Send them along** above the box to send the files' contents with the message, as Claude Code does (text files up to 100 KB each, images as images when the model takes them).
- The list is git's in a repository (so ignored files stay out), and a walk that skips hidden and dependency folders elsewhere.
- Your browser fetches it once and matches as you type, so suggestions never wait on the network.

## Shell commands

- `!git status` runs in the session's folder, and HADAL sees the command and what it printed with your next message, as in HADAL's terminal app.
- `!!git status` shows it only to the people here.
- While it runs, a row says so, with Stop (it is in Running now too).
- A restart while it runs does not run it again: its entry says it was cut off.
- With Lancet Guard on, a command from anyone but the owner must be one the guard allows outright.
- A command HADAL sees counts as its person's message: HADAL works for them from there, as for a steer.
- These are a person's own commands, not HADAL's: plan mode does not hold them back.
- Stop one from its row, or from Running now on any device.

## Anchored edits

- The built-in **Anchored edits** module (`anchored-edit`) selects the edit style with its **Edit style** setting.
  `exact` is the default: `edit` keeps its exact `oldText` or `newText` replacements and `read` stays plain text.
- `anchored` makes `read` show each line as `LINE#HASH|TEXT`: `LINE` is its 1-based line number, `HASH` is the
  12-character SHA-256 prefix of the trimmed line, and `TEXT` is the line. Truncation and the unread-line map stay
  as they were.
- `edit` then takes `edits: [{ line, hash, replacement }]`: `line` is the source line text to find, compared
  trimmed; `hash` is its 12-character hash from `read`; and `replacement` is the full new text for that line, which
  may span lines with `\n`.
- Every edit resolves against the original file before anything is written: missing lines, duplicate lines, wrong or
  malformed hashes, overlapping edits, and identical replacements are refused with guidance to read the file again.
  Multiple edits are one atomic write; a refusal writes nothing.
- A JS/TS result must pass a syntax check (brackets, strings, template literals, comments, and regular expressions)
  before the write. Other file types skip that check. BOM and LF or CRLF endings are preserved and hashes match the
  same normalization as exact edit. Diff details and the `edit` card stay as they are.
- Anchored edits work on SSH hosts too, through the call's environment; read-first, Lancet Guard, host approvals,
  folder locks, loop guard, and tool repair keep working.
- The setting is `extensionSettings["anchored-edit"].style` (`anchored` or `exact`). An explicit module setting wins; otherwise the conversation model's profile `editStyle` decides per session (`null`, the default, means exact). Modules can read the module setting from the `anchored-edit` service (`web.use("anchored-edit")`).
  A change applies to the next read or edit call without a restart. Turning the module off restores exact edits.

## Sandbox mode

- The built-in **Sandbox** module (`sandbox`) runs local shell and codemode commands under bubblewrap on Linux: the
  `bash` tool, `!`/`!!` commands, **Done when** checks, background tasks, and codemode scripts that call shell-running
  tools. See [docs/sandbox.md](../sandbox.md).
- **Mode** in Menu → Extensions is `workspace-write` by default (session folder and private temp writable, everything
  else readable and read-only), `read-only` (reads only, no writes), or `full-access` (no wrapper).
- Restricted modes have the network off by default; **Allow network in restricted modes** turns it on while keeping
  the filesystem limits.
- Without bubblewrap, restricted modes warn in the log and to the owner before running commands as before.
- Commands on SSH hosts (`host: "name"`) and SSH-host workspaces are not wrapped by the local sandbox. Folder locks
  still guard file tools and compose with the sandbox, and a lock's refusal still wins without bubblewrap.

## Background tasks

- Since 0.24.0, HADAL's `background` tool starts a command without waiting for it: a dev server, a watcher, a long build or test run.
- It runs in the session's folder, reads what the command printed since it last looked (the last 20,000 characters at most), lists the session's tasks and how they ended, and stops one: every process it started, politely, then by force after 4 seconds.
- A task runs while any process of its group runs, so a command that starts a server in the background and exits keeps its task running.
- A daemon that leaves the group (a build tool's) does not keep it running: the task ends, says which processes it left, and a stop ends them too.
- When a task ends by itself, HADAL gets a message that starts with `[background]`, with its exit code and the end of its output, as data.
- HADAL can start one without it.
- Tasks that end together go as one message, which joins the run in flight at its next pause rather than starting another turn (a steer, as a subagent's report is): several ending cost HADAL one turn, not one each, and the answer it was writing keeps its place.
- A task someone stops is not told about.
- In the conversation, that message shows as a card each, a group for several: the task's id, how it ended and how long it took, its command, and the last 8 lines of its output as printed, with the rest behind **Show all** (a person who types `[background]` themselves keeps their message as theirs).
- Each command runs detached from the server, with its output in a log in the data folder (`background/`, in 4 MB segments), so it goes on across a restart from the app.
- Stopping the whole service (systemd) ends it.
- A durable task watches each one, and after a restart finds the same processes again by their pid, start time, and a marker in their environment.
- A start is reserved before its process starts, so a tool call run again after a crash never starts the command twice: the watch adopts the processes it finds by their marker.
- With none left, it tells HADAL the exit code the command left, or that how it went cannot be known.
- A start passes Lancet Guard as a bash command does, and plan mode blocks it (listing, reading, and stopping stay allowed).
- Each task shows in Running now, where anyone who may steer the session can stop it.
- While any runs, the session's status line shows **N in background**, its row in the session list shows a terminal mark with the count, and the rail's Running now button counts the session (since 0.25.0).
- A tap on that count opens **Background** (Menu → **Background** opens it too, also when nothing runs): the session's commands, the newest first, and what the open one printed, as it comes.
- It asks again once a second while the task runs, so a dev server's log scrolls by itself.
- A scroll back up stops it following, and **Jump to the end** goes on.
- A tap on another command in the row above the log switches to it.
- **Stop** is there for anyone who may steer.
- Watching a task takes nothing from HADAL: what it reads next stays where it was, so HADAL still gets every line it has not read.
- Past the 20,000 characters the sheet keeps, or past what the log still holds, it says how many bytes it did not show.
- Limits: 10 running at once in a session (the owner changes it in Menu → Extensions, under Background tasks).
- A log past 50 MB loses its oldest segments, whole, and a command that writes more than 200 MB in a quarter of a second, or more than 500 MB in 10 seconds, is stopped at once, and HADAL is told why.
- The last 20 ended tasks of a session stay readable.
- Sessions only: not subagents or Lantern.
- Linux only (it follows processes through `/proc`).
- It needs bash and `split`.

## Folder locks

- The owner locks a folder from the session list's Folders tab.
- The lock sheet picks a policy: local models only, local and Claude, local and US cloud models, or a custom set of US companies.
- A session working in the folder is sealed to that policy, its subagents too, and the seal lasts after an unlock.
- `model-origin.ts` classifies a model by its maker and family, so a US gateway serving a Chinese model is blocked, and an unknown model stays blocked.
- Every other session sees the folder as empty.
- A lock may also name a copy on an SSH host: a sealed session may use that host only inside the mapped path, and a command there asks you first. See [folder-locks.md](../folder-locks.md).

## SSH hosts

- Menu → **Hosts** (the owner's): other machines HADAL can work on, each with a name, an SSH destination (`user@address` or a Host from `~/.ssh/config`), an optional folder and shell, a note for HADAL, and a mode.
- HADAL's bash, read, write and edit then take `host: "name"` and run there over one SSH connection kept open (a control master under `~/.hadal/hosts/`), with the system's `ssh`, so your keys, agent and SSH config apply.
- **Allow** runs HADAL's calls, **Ask** waits for someone to allow each one, as Lancet Guard's questions do, and **Off** hides the host.
- Stopping a call, or its timeout, stops the command on the host too.
- Read first guards the host's files as it does local ones, and a bash call that starts with `ssh <host>` is sent back to the `host` argument.
- **Test** connects and says how long the host took to answer.
- Each call that leaves this machine shows its host's tag in the tool log (`@gpu`), and a group of calls says which hosts it used.
- The session's readout (the rail on a desk, the line under the message box on a phone) names the host reached most recently.
- A tap opens **Where commands ran**, a newest-first log of bash, read, write, edit, and `!` commands, with a count for each machine and a row that opens its call.
- With no hosts, the tools are as they were.
- Turn the feature off with **SSH hosts** in Menu → Extensions.

## Running now

- Menu → **Running now** (also on the sidebar's rail and in the launcher) shows, in the conversation's place as the subagents board does, everything at work and everything scheduled in the sessions you can see.
- A **Coming up** timeline at the top has a lane per session: its scheduled messages as marks at their times (a diamond for a repeat, a ring for one that goes out once, amber while a spend limit or a lost right to steer holds it), a bar for how long the session has been at work, and a line at now.
- 24h, 3d, or 7d, it scrolls sideways, hovering a mark says what and when, and hovering (or tapping) a session's bar shows the last message sent to it, which its run works on.
- Under it, filter pills (All, Running, Scheduled, Needs approval, Held) and a search, then one row per session: the session, with its folder, Busy, calls to approve, and **Stop** on one line under its name.
- **Now**, what is at work there from Pi Durable's task graph (answers, tool calls, subagents, compactions, background tasks, shell and extension commands, Lantern's follows and watches) with how long each has been at it, Stop where it can stop, and the session's model and spend.
- **Schedule**, its scheduled messages with the next time, the repeat in words, and how many times each went out.
- A schedule picked there or on the timeline opens at the side on a wide screen, under the rows on a narrower one, and in a bar at the bottom on a phone: its message, repeat, next time in its own zone, who set it up, its next five times, **Open session**, and **Cancel**.
- **Needs you** (calls waiting for approval, held schedules) and **Next up** stay beside it.
- Esc, back, or × closes it.
- It asks the server again every 2 seconds while it shows.

## Watch a pull request

- Menu → **Watch pull request**, `/watch` (or `/watch 123`, `/watch <PR address>`), or HADAL's `watch_pr` tool, which it can start after opening a PR (HADAL only for its folder's repository, by number; a person for any).
- Until the PR is merged or closed, HADAL looks at it on GitHub every few minutes with the `gh` command signed in on the server.
- It tells HADAL in the session what needs doing, as a message sent through the watch for whoever set it up: checks that failed on its last commit (once all of them finished, with the end of each GitHub Actions log), conflicts with its base branch, and new comments and reviews.
- Only comments from the repository's owner, and from organization members and collaborators whom GitHub says can write to it, count, and bots' reviews (a member may only read, a collaborator only triage: `gh` asks GitHub, at most every ten minutes for each person, and GitHub tells only an account that can push there, so on a PR where yours cannot, such as a fork's PR to someone else's repository, only the owner's count, and the watch says so).
- Your own account's (which HADAL posts as) only when they mention @pi in their own words (not in a quote or code), so HADAL never answers itself.
- Comments keep their lines (a suggested change is code), 30 at most in a message (read newest first, so a burst never hides the new ones).
- Each is told once, and what does not fit in one message comes in the next.
- Nothing goes while HADAL is busy there or, with take turns on, while someone else drives (the bar says it waits, and nothing counts as failed).
- A watch sends 10 messages at most.
- While Triggers is off it asks GitHub nothing.
- A bar above the message box shows the PR, its checks, and how many messages went, with **Stop**.
- It ends, with a line in the chat and a notification, when the PR is merged or closed, when there is more to tell than it may send, after two weeks with nothing new, or after an hour of looks that failed (the bar says why).
- Logs reach HADAL fenced as data, which nothing in them can end early, and titles, check names, and branches come on one line, quoted, as data too.
- It needs `gh` installed and signed in (`gh auth login`) on the server, on GitHub Enterprise hosts too: a host other than github.com is used only when `gh` is signed in there (`gh auth login --hostname <host>`; a token only in `GH_ENTERPRISE_TOKEN` does not count), for HADAL, Lantern, and people alike, and HADAL names a PR by address only on github.com or its folder's own host.

## Watch a repository

- Tell Lantern in plain words, such as "watch acme/api: when CI fails on main, fix it and tell me" or "when I open an issue labelled pi in acme/web, work on it": it sets up a watch that looks at the repository on GitHub every few minutes with `gh` (no public address needed, unlike a webhook), and what is new there (issues and pull requests opened, CI failing on a branch, releases, someone writing @pi, as a word of its own, in a comment or an issue) comes to Lantern, or to a session you name, with your instructions.
- Lantern then acts on it: it starts a session in the repository (its checkout here, or a clone it makes in the data folder's `repos/`), sends it the task, follows it, and tells you what came of it.
- A watch can be narrowed to a label, to issues assigned to you, or to a branch's CI (mentions of @pi are not narrowed).
- CI is the branch's own runs: pushed to it, scheduled, started by hand or through the API, or started by another workflow, in the repository itself, never a pull request's or an issue's (a renamed repository keeps working).
- Only repositories `gh`'s account can push to can be watched or worked on, and issues and pull requests count only from the repository's owner, and organization members and collaborators whom GitHub says can write to it (and bots' pull requests), unless you turn on **From anyone** on the watch in Menu → Webhooks and watches (Lantern cannot).
- @pi always only from them.
- Lantern works in a checkout of a session you started, or in a clone it makes, which appears only once complete (a clone a restart cut off leaves a `~part-…` folder, removed at the next clone of that repository).
- A different folder already where the clone goes is reported, never overwritten.
- While Triggers is off, watches wait and ask GitHub nothing.
- While Lantern is off, a watch to Lantern holds what it found, and its note says so.
- What came from GitHub is fenced as data, each thing is told once, ten in a message and twelve messages an hour at most (the rest come next), and a look that fails is tried again, less often each time, with the reason shown.
- Menu → **Webhooks and watches** lists the watches, to remove one.
- Ask Lantern ("what are you watching?", "stop watching acme/api").
- Lantern can also start a PR watch on a session ("see acme/api#12 through"), and HADAL's own `watch_pr` takes a PR in another repository it can push to by its address or `owner/name#12`, telling HADAL to work in a checkout of it.
- Part of the **Triggers** extension.

## Webhooks

- Menu → **Webhooks and watches**: an address that other services (GitHub, a deploy, a monitor) post to, each post becoming a message to HADAL in a session, or to Lantern, as the work of whoever made the hook: their instructions first ("When a deploy fails, find out why and fix it"), then what was posted, trimmed of noise such as API addresses, and fenced as data.
- Lantern gets them as folded cards and decides what to do: start a session, message one, or tell you.
- A GitHub hook is signed: GitHub gets the address and, separately, a secret (its Payload URL and Secret), and a post gets in only with GitHub's signature made with it, so whoever sees the address (the repository's admins do, in its settings) cannot post as the hook.
- Unless a GitHub hook is made **From anyone**, what people outside the repository wrote does not reach HADAL (the repository's people are its owner, and the organization members and collaborators whom GitHub says can write to it, asked through `gh`, which must be signed in to the host and able to push there, or else only the owner counts; bots count on pull requests and what is said on them, never on issues): a post an outsider started (their issue, comment, pull request, review, or discussion) is dropped with a 202 that says so.
- In a post the repository's people started, the body of anything an outsider wrote in it (the issue under a member's comment, a review thread's comments) is left out, its title kept.
- A workflow run goes only when a branch of the repository itself started it (a push, a schedule, a manual or API dispatch, or another workflow), so one a pull request (a fork's too), an issue, or a comment started is dropped, and so is one whose head repository GitHub does not show.
- Workflow jobs, check suites, and check runs do not say where their run came from, so they are dropped too, as are a commit status on no branch of the repository (a fork's commit) and a security advisory someone reported.
- Pushes, releases, and other posts that name no author go as they came.
- A hook for another service has the secret in its address instead: anyone who has the address can message HADAL as the hook's person.
- **New secret** shuts out the old one, for an address or a secret that got out.
- Anything else gets 404.
- A post GitHub sends again goes to HADAL once, GitHub's ping gets an answer and is nothing for HADAL, a hook takes 30 posts an hour of up to 5 MB each (the server reads eight at a time, two to one hook, each within 15 seconds; past that, 503 with Retry-After), a hook to Lantern answers 503 while Lantern is turned off, and a post that cannot go now (someone else drives, a spend limit) gets a 409 that says no more.
- Services must be able to reach the server: through a tunnel, a public address works for GitHub.
- People who can steer make hooks for the sessions they can reach.
- Each sees their own, the owner every one.
- Choose **Edit prompt** to change a hook's instructions, then **Save** or **Cancel**.
- Only the hook's creator or the server owner can save changes, and they need steering rights.
- You can enter up to 2000 characters.
- Leave the instructions empty to ask HADAL to summarize what happened and whether anything needs doing.
- Saved changes apply to later posts.
- The address, secret, destination, and usage history stay unchanged.
- The watch and webhooks are the **Triggers** extension: turned off, watches wait and hooks answer 503.

## Spend and limits

- Menu → **Spend** shows a large total and usage bars (against a limit, or the largest spend in that group): what HADAL spent per person (the work goes to whoever asked for it) and per session, subagents included.
- The owner can limit a session or a person: past the limit HADAL takes no new messages there, scheduled messages and goals stop, a run that crosses it stops, and subagents' reports wait instead of starting HADAL again: the subagents bar says why (the owner gets **Raise it**), and they go to HADAL together once the limit is raised, those that were in the queue when the run stopped included.
- The status line shows a session's spend and limit.
- For a session with a limit that started linked sessions (Agent Teams), the spend it shows, here and in the sheet, is the team's, as its limit counts it.
- Lantern's row shows its limit too, and Lantern's notices (such as a stop at its limit) show in its panel.
- Spend per person counts from the first start of a version with this feature.
- What was spent before shows for its sessions only.

## Browser use, per session

- HADAL uses the browser only in a session where a person turned it on: the **Browser** switch by the message box, beside Plan.
- Off, the `browser` tool is deferred, so the model is offered neither it nor its guide and a local model spends no context on it.
- People still use the Browser panel.
- On, HADAL asks first, as the owner sets in Extensions → Browser: before a site no one allowed in the session yet (allowed once, it stays allowed there), before this machine, the local network, the tailnet, or a file (or never, or always), before clicking or pressing Enter on something that signs in, submits, sends, buys, or deletes, and before every script, which the card shows (or never).
- Blocked sites are never opened, always-allowed ones never ask.
- HADAL never types into a password or payment field: it asks the person to type it in the panel.
- A **Deny** stops the call, and HADAL is told not to try another way.

## Lancet Guard

- Off by default: the owner turns it on in Menu → **Extensions**.
- If `specpi-lancet-guard` is installed in Pi and turned on there too, its rules and classifier check every bash, write, and edit call, and each command HADAL starts in the background.
- A "risky" or "unsure" verdict shows Allow/Deny buttons to everyone in the session.
- The answer survives restarts.
- The classifier needs the LANCET Nano model, a one-time download of about 109 MB.
- While it is missing, the guard row in Extensions says so and the owner gets a **Download** button there: it fetches the pinned release from GitHub, checks it against fixed checksums, and installs it where HADAL's own `/lancet-guard setup` puts it, so HADAL uses it too.
- Progress shows in every tab, and nothing downloads it without that button.
- A guard that is on without its model blocks the bash calls its local rules leave open, and the status line shows "guard failed".
