# HADAL features: Sessions, runs, and people

How HADAL keeps work, how a session changes, and how people share one.

## Durable runs

- Every model request, tool call, queued message, and subagent is a durable task in one SQLite file.
- Kill the server mid-run and start it again: the run continues.
- A tool call that was cut off reruns if it is safe to.
- Otherwise the model is told it was interrupted.

## Forks

- Tap HADAL's reply → More → **Fork from here**: a new session with everything up to that reply, which then goes its own way.
- Tap one of your messages to **edit it and send it again**, or send any message again, to the same model or another one (a retry).
- Each makes a new session that forks just before the message.
- The original stays as it is.
- A fork gets its own chat (with the pins of what it inherited), a link back to where it came from, and optionally a git worktree of its own.

## A new context

- Menu → **New context** (or `/reset [note]`): HADAL starts fresh and no longer sees the messages so far, while everyone still does.
- An optional handoff note carries over what matters.

## Instructions for HADAL

- Menu → **Instructions for HADAL** (or `/instructions …`): ground rules HADAL gets with every message in this session, such as "use pnpm, not npm".
- Everyone in the session can see them.

## Memory

- Short lessons HADAL keeps across sessions: how to build and test a project, a gotcha it hit, a convention, a preference someone stated.
- HADAL proposes one with its `memory` tool (one or two sentences each, never secrets) only when a person asks for it, or when HADAL is sure that it will help in many later sessions, never for a one-off detail, and proposes fixing or forgetting one that turns out wrong.
- The owner approves.
- What HADAL reads (a web page, a post, a comment, a file) could talk it into a "lesson" that would reach every later session, so nothing HADAL saves, changes, or forgets counts until the owner says: **Approve** and **Discard** show right under HADAL's memory call, with the words that wait and where they would apply (this project, or everywhere: every session and Lantern), and in the sheet.
- Approve approves only what you saw: if HADAL changed it since, the app says so and shows the new words.
- Lessons and project names are kept on one line, without invisible characters, so HADAL reads only what the owner saw.
- A change or forgetting HADAL proposes leaves the lesson as it was until then.
- Lessons you add yourself count at once.
- Each is for this project or for everywhere: a project's lessons reach every later session in the same repository, its worktrees included (or the same folder, outside a repository), and everywhere's reach every session and Lantern.
- Menu → **Memory** (its hint says how many apply here and everywhere) lists them in those two groups, each with who saved it and a link to the session it came from (when you may see it), with Edit and Forget.
- Type one in to add it by hand, for this project or everywhere, or use `/remember run the tests with make check` or **Remember…** on a message.
- A guest's lessons wait for the owner too, and a guest's change to one in force is a proposal they can withdraw.
- What waits shows at the top of the owner's sheet.
- The menu's hint says how many.
- Lessons waiting take no room from the approved ones, and a person (or HADAL for them) may have 20 waiting at most.
- Only the owner, or whoever saved a lesson, changes or forgets it.
- Viewers only read.
- A project keeps 40 lessons and everywhere 30.
- Past that, forget one first.
- Changes show as lines in the chat.
- Turn it off in Extensions.

## Plan mode

- The **Plan** chip by the message box (or `/plan`): HADAL reads files, runs read-only commands, and uses tools their extensions mark read-only, then proposes a plan.
- Writing, editing, and other commands are blocked.
- Subagents inherit plan mode and explore under the same restrictions.
- **Approve plan** turns plan mode off and tells HADAL to go ahead.
- It waits until HADAL has answered since plan mode went on.

## Scheduled messages

- `/schedule in 2h check the deploy`, `/schedule tomorrow 9am …`, or `/schedule every weekday 8:00 summarize CI`, or Menu → **Scheduled messages**: HADAL gets the message at its time, in this device's time zone, even with nobody watching, and the people in the session get the usual "HADAL finished" notification.
- HADAL can schedule its own follow-ups with its `schedule` tool.
- Each schedule is a durable task: a restart while it waits keeps waiting, one after its time sends at once, and none is ever sent twice.
- A schedule is cancelled, with a line in the chat saying why, once its person can no longer steer the session or a spend limit is reached.
- A repeat whose last message still waits in the session's queue (HADAL is at work, or a run failed and holds it) sends no other at its next time: the time is skipped, a line in the chat counts the skips, and the Schedules sheet, the Running now board, and HADAL's `schedule` tool list show how many there were (since 0.28.1).
- Limits (settable since 0.24.0): a session holds 50 schedules, a message 4000 characters, a repeat comes at most every 10 minutes (a short repeat can cost money in model calls), and `in …` reaches 366 days ahead.
- The owner changes each in Menu → Extensions, under Scheduled messages.
- A change applies at once, to new schedules only.
- Archiving a session that has repeating schedules says how many keep running there, with a tap to see them, and its Schedules sheet marks it as archived.
- Nothing stops or moves (since 0.28.0).

## Auto-archive

- Auto-archive is an extension that is on by default. Every 6 hours, the first time 2 minutes after the server starts, it archives sessions with no messages or runs for 30 days.
- Archiving only sets the reversible archived flag. Nothing is deleted: messages, documents, and the session stay, and the session can be brought back from the Archived tab.
- Sessions with a run in progress, already archived sessions, and sessions with repeating schedules stay as they are.
- Menu → Extensions → Auto-archive sets the idle days, from 0 to 3650. 0 turns auto-archive off.

## Bulk archive

- The archive button in the session list's head opens **Bulk archive**. It matches active sessions the person can see by older-than days (default 30; 0 or empty for any age), folder contains, model contains, and words in the title, folder, or model.
- Before anything changes, a dry run counts the matching sessions and says how many busy sessions and sessions with repeating schedules will be skipped. Confirm with **Archive N sessions**.
- It archives in batches of 50 commits. The active list and archive count update once per batch, not once per session. If a later batch fails, finished batches stay archived, the result says how many were archived and how many remain, and the run stops; nothing is rolled back or deleted.
- It only sets the archived flag. `updatedAt`, messages, documents, folder-lock seals, and schedules stay as they were. Busy sessions, sessions with repeating schedules, Lantern, already archived sessions, and sessions outside the person's access are not archived. One-time schedules do not block it.
- Archived sessions are reversible with the existing Unarchive action and undo notices in the Archived tab, and the dialog refreshes the archive page after a run.
- API: `POST /api/sessions/archive` with optional `{ dryRun, olderThanDays, folder, model, q }` returns `{ dryRun, matched, skipped: { busy, repeating }, eligible, archived, archivedIds, batches, remaining, remainingIds, error? }`. It needs steering rights (`requireSteer`); a scoped person matches only their sessions. `dryRun: true` changes nothing. The route is registered before `POST /api/sessions/:id` so `archive` is not read as a session id.

## Done when

- `/until npm test`: after each of HADAL's answers, the check runs in the session's folder.
- While it fails, HADAL gets the end of its output and keeps going, for five checks at most.
- A bar above the message box shows how it stands.
- With Lancet Guard on, the check must be a command the guard allows outright.
- In plan mode the check waits until the plan is approved, and past a spend limit HADAL stops going on.
- A check cut off by a server restart is not run again, as it may have done part of its work: HADAL hears so, and its next answer is checked.

## Find in session

- Ctrl/⌘+F, `/find`, or Menu → **Find in session**: every message, command, and note in the session, earlier history included, newest first.
- Tap one to jump to it.

## Stop with Esc

- Esc twice stops HADAL while it works.

## Session titles

- A session is named after its first message.
- A long first message, or one that runs a skill or prompt template (`/skill:name`, `/review …`), gets a short title written by the session's own model (its cost counts as the session's), unless someone renamed it first.
- A command's title is written from what it sends, not only its name.
- A reply that is no title, such as a model thinking aloud or one cut off at its length limit, leaves the first message's.

## Prompt templates

- HADAL's prompt templates (`~/.pi/agent/prompts/*.md`, the project's `.pi/prompts/*.md`, and the paths in HADAL's settings) show up as slash commands: `/review src/auth.ts` sends the `review` template with its arguments filled in.
- HADAL's skills do too, as `/skill:name what to do`: HADAL gets the skill's instructions with the request.
- The `skills` setting of HADAL's `settings.json` works as in the terminal app: `-path` and `!pattern` leave skills out, `+path` puts one back, and a relative entry starts from HADAL's folder (since 0.28.0).

## Project trust

- A project's own skills (`.agents/skills`) load only in a project HADAL trusts, as in HADAL's terminal app.
- When a session's project has some and nobody has decided, the owner is asked above the message box: **Review** says what trusting it loads, here and in HADAL's terminal app, and offers to trust the folder, the folder above it, or not.
- **Don't trust** answers at once, and **Not now** (×) puts the question off in that tab.
- `/trust` or Menu → **Project trust** changes the answer later.
- Answers are saved where HADAL's terminal app keeps its own, so a project trusted there is trusted here too.
- HADAL has the skills from its next message.
- A project's `.pi/skills` load until it is told "Don't trust", then stay out too (HADAL's terminal app asks before loading them at all).
- The sheet lists both kinds and says what each answer does to them.
- Only the owner is asked.

## A session's folder

- **New** (or Alt+N) opens a folder picker laid out as a desktop's file dialog, in the folder of the session you are in (or the server's folder, on the home screen): the path on top (tap a part to go back up, or its end to type a path), places at the side (Home, Computer, the server's default workspace when it is another folder, and recent folders; pin the default workspace there to start every new session in it, in this browser, since 0.28.0), the folders where you are, and **Cancel** and **Open** at the bottom, with **Own git worktree** and **Show hidden** beside them.
- With a mouse, a click selects a folder and a double click goes into it.
- On a touch screen, a tap goes into it.
- **Open** starts the session in the selected folder, or in the one you are in, as the **Folder:** line says.
- Keys work as in a file dialog: arrows, Enter, Backspace to go up, letters to jump, `/` or Ctrl+L to type a path, Ctrl+Enter to open.
- The star on the **Folder:** line keeps that folder among the places as a favorite (tap it again to let it go).
- Favorites are each person's own, saved on the server, and change at once on all their devices.
- While New session is open, Ctrl+1…9 (⌘1…9 on a Mac) starts a session in one of the first nine, with **Own git worktree** as it is set.
- **New folder** makes a folder where you are and goes into it.
- A typed path that is not there yet offers **Create it**.
- Menu → **Working directory** (or `/cwd`) moves a session with the same picker.
- Someone invited to one session cannot browse or make folders.
- The launcher lists these too: **New session here** for the folder you are in, and **New session in** and its name for each favorite.
- Each starts a session there at once, without a worktree of its own.

## Branch

- The top bar shows the git branch the session's folder has checked out, under the session's title beside the folder, and follows it when HADAL or anyone else switches (in a terminal too, within seconds).
- Tap it (or Menu → **Branch**, the launcher, `/branch`, or the branch in Changes, which stays in sight however long the folder's path) for the branch picker, down from it: the folder's branches with the current one first, then the newest, each with its last commit and how far it is ahead of or behind its remote branch, and the remote branches it has no local branch for.
- Type to search.
- A name that is no branch yet makes one from what is checked out (spaces become dashes), and a remote branch becomes a local one that follows it.
- Uncommitted changes come along, and when git would overwrite them it says so and nothing changes.
- A branch checked out in another worktree is listed but switched to only there.
- Switching changes the files under HADAL, so as with moving the session to another folder it waits while HADAL works and, while taking turns, is the driver's.
- HADAL is told.
- Viewers see the branch.
- Someone invited to one session can look but not switch.

## Worktrees

- A new session (the New session sheet) or a fork (the message sheet) can work in a git worktree of its own: a branch, apart from the folder it came from, which starts with that folder's files as they are.
- Menu → **Worktree** removes it (not while HADAL works in it).
- Its branch stays.

## From a terminal

- `hadal cli` is a tab in a session, not a second app.
- It signs in with the data folder's owner token, joins the session you used last (or asks, or takes `--session 12`), and draws the answer as it is written, each tool call on one line, a failed run in red, and approvals with a `y` or `n`.
- The run lives on the server: Ctrl+C detaches and prints the command to rejoin, and a server restart reconnects the stream and brings the whole view.
- A session the terminal made shows a `terminal` chip in the session list, and opens in the browser at `/s/<id>`.
- With no server on the port it starts one, and stops it on exit unless you pass `--leave`.
- `hadal run -p "text"` sends one message, waits, and exits 0, or 1 after a failed answer.
- Since 0.29.0 ([cli.md](../cli.md)).

## Continue a HADAL session

- A session of HADAL in the terminal can carry on here.
- The owner picks it from **Continue a HADAL session** in the New session sheet (or the launcher): HADAL's sessions on this computer by folder, newest first, with a search through their titles, folders, and words, and for one its folder, model, and last messages.
- **Continue in Pocket** makes a new session in its folder, with its model when that one is signed in here, and its whole conversation to read.
- HADAL gets the context HADAL itself builds from the file: what a compaction summarized, and HADAL's context edits, stay as HADAL had them.
- HADAL's system prompt and extensions' state stay behind, and nothing HADAL did runs again: a tool call that never finished gets a result saying so.
- The session's file is only read.
- The list marks sessions already continued here, and says when HADAL went on in the terminal since.

## Export

- Menu → **Export as Markdown** (or `/export`): the whole history as a Markdown file, with tool calls folded into `<details>` blocks.

## Multiplayer

- Any number of browsers can watch and steer the same session live.
- The status line under the message box shows how many are here, how full the context is (after a compaction, an estimate marked ~ until the next answer measures it), the cache hit rate, the cost, and a pill that says whether Lancet Guard is on (it opens Extensions).
- **Reply speed** in Appearance (or the launcher) adds how fast the last answer came: its tokens per second and how long its first token took (a response delivered in one buffered flush has no speed, only that wait).
- It is off until you turn it on, in each browser.
- On a touch screen, a tap on the line says in a notice what its items mean.
- On a narrow screen the line keeps to one row where it can.
- Where it does not fit, it gives up these in turn, only as far as it must: the speed's long words ("42 tok/s · 1.2s"), "1 here" while you are alone, the word "guard" (the shield stays), the word "context" (the meter stays), the cache, and the wait for the first token.
- "Sign in another device" makes a one-time invite link, a QR code, and a short code to type on the other device's sign-in screen.
- The owner can tick **Sign in as me (owner)** to sign their own other device in as the owner, with the owner's notifications, instead of as someone new.
- Messages show who sent them.

## Profile pictures

- Menu → **Your name** (or the round button at the bottom of the side rail) has **Add photo** and **Remove photo**.
- The picture is cropped to a square and shrunk in the browser, kept in the data folder, and replaces your initials in the people lists, the rail, and on your messages for everyone who can see you.

## Working together

- The top bar shows who else is in the session (an avatar with a mark that greys when their tab is in the background, and how many more), and "Alex is writing to HADAL…" warns before two people steer at once.
- The **People** panel opens beside the conversation on wide screens, where it takes the Browser panel's place, and as a sheet on phones.
- Its header counts the people here.
- The roster shows their online or away state, typing, and role.
- A **Take turns** card starts or turns off shared driving with the same permissions as the menu.
- It has: - **Chat** for the people in the session, which HADAL does not see.
- Your messages are right-aligned accent bubbles.
- Other people's are left-aligned, with their name and time above.
- Quotes sit above the bubble, and the pill-shaped message box keeps a dismissible quote strip.
- The latest pin stays above the chat.
- Type `@` to mention someone (they get a notice wherever they are), tap **Discuss** under a reply of HADAL's to quote it, and tap a chat message to **Send to HADAL**, pin, or copy it.
- Changes show up here as activity lines ("Alex stopped the run", "Tanner switched the model to …", "Alex allowed the bash call: …"), and as a notice to everyone else in the session.
-   - **Pinned** replies and chat messages.
-   - **Notes**: one shared page per session.
- This browser keeps your unfinished edit for your account and session through tab or panel changes, switching sessions, and reloads.
- Signing out clears it.
- Save, Cancel, or **Use theirs** clears that edit, not a newer draft from another browser tab.
- Saving over someone else's newer save still asks first, including after you return to a draft.
- If browser storage is blocked or full, the draft stays until a reload and a warning asks you to save first.
-   - Under HADAL's answers: emoji reactions, **Discuss**, and **Pin**.
- Queued messages show who queued them.
- Approved or denied tool calls show who decided.

## Take turns

- Menu → **Take turns**: one person drives and only they send to HADAL or change its settings.
- Others tap **Ask to drive**, the driver hands over, and anyone can take the wheel when the driver has left (the owner always can).
- Anyone who can steer can still stop a run.

## Roles and invites

- An invite can let someone **steer** or make them **view only** (they read, react, and chat, but cannot send to HADAL, approve, or upload).
- It can cover **every session** or **only this session**, and lasts 15 minutes, an hour, a day, or a week (**Expires after**).
- Either way it works once, and a restart keeps it.
- Changing what the sheet's invite grants, or how long it lasts, ends the one it showed.
- **New invite** makes another and leaves the one before working.
- Only the owner can make an owner invite (**Sign in as me (owner)**): it makes no one new, but signs the device in with the owner's token, so it has full control, works once, and always expires in 15 minutes.
- Rotating the owner token (`--rotate-token`) signs out every device signed in that way, and ends owner invites not yet used.
- Menu → **People** lists everyone, who is online, and when the others were last here.
- The owner can change what each person may do or remove them.
- The session list shows who is in each session, and a dot marks new chat messages.

## Notifications

- Menu → **Notifications** turns on push notifications for a device: HADAL finished (or HADAL stopped with an error, with why: a run that failed with no answer of its own, as when its context could not be compacted, says so too, and the open session keeps a "Run failed" line until the next run starts; since 0.28.1), HADAL needs approval, someone @mentioned you, or a chat message in a session you take part in.
- You only get them while you are not looking at that session.
- An approval can be denied from the notification, and allowed there when the whole call fits on one short line.
- The home-screen icon counts the sessions that need you.
- They need an https address: the Cloudflare Tunnel or Tailscale Serve, or another tunnel such as ngrok in front of **This device only** (`--access local`).
- On iPhone, add HADAL to the home screen first.
- The server signs pushes with its own keys in `~/.hadal/push.json`.
- In a host around HADAL (an app such as HADAL GUI), they come as the app's own notifications, with no https address needed, while the app runs ([docs/embedders.md](../embedders.md)).

## Session tags

- Off until the owner turns it on in Menu → **Extensions**.
- Shared labels on sessions, which show as chips under each row's title.
- To tag sessions, hover a row and click its tag button, hold a row (on a touch screen), or select rows (Ctrl/⌘+click, or **Select**) and choose **Edit tags**, or use **Edit this session's tags** in the launcher: add a tag, take one off, then Save.
- Tags are lowercase, up to 32 characters each, and 10 on a session at most.
- A change to several sessions saves on all of them or on none.
- The filter button in the session search, or a tap on a chip, shows only the sessions that have every chosen tag.
- The tab keeps its filter until it closes.
- **New** in the Sessions head, while the filter is on, gives the new session the chosen tags, so it stays in the list.
- The list's search and the launcher find sessions by their tags too.
- People who steer every session edit tags, viewers see them and filter by them, and people invited to one session do not see them.
- Each person sees only the tags of the sessions they can see. Since 0.20.0.
- It uses the session list's extension points, which other extensions can use too ([browser-modules.md](../extensions/browser-modules.md#the-session-list)).

## The queue and the bars above the message box

- Messages waiting for HADAL show above the message box, with how many wait whenever not all of them show.
- With the bars there (the subagents bar, plan mode, a goal, a PR watch, a trust question, who drives), they take less than half of the room they share with the conversation when the bars fit in it, and the conversation keeps the rest, staying where you were reading.
- The bars always show whole.
- The queue and the subagents' list take what the bars leave, and scroll.
- Unfolding the subagents bar gives the list the room, one whole row at least: the queue shows fewer rows, or folds to how many wait.
- With several bars on a short screen, the plan, goal, watch, and trust bars keep one line each, their words cut short and their buttons whole.
- When even that does not fit (a phone on its side with every bar up), the stack scrolls, and the conversation keeps a quarter of the room, or a few lines, whichever is less.

## HADAL's questions

- Since 0.27.0, HADAL's `ask` tool asks the person it works for 1 to 4 questions on a card at its call, when a decision changes the work and only they can make it.
- Each question has a short tag, the question, and 2 to 4 answers as buttons, each with a line under it.
- A tap chooses one (or several, where the question allows it), and **Or type your own answer** takes a typed one instead.
- **Send** is on once each question has an answer.
- **Decline** answers nothing, and HADAL goes on with its best judgment.
- HADAL waits for the answer, for hours if it must, and after a restart the same card asks again.
- HADAL gets one line per question (`Storage: Local storage`), and the call shows each question and its answer to everyone in the session.
- The card shows, and notifies, as an extension's question does (below).
- It runs in plan mode, the guard never asks about it, and subagents do not have it.
- The **Ask** module, on by default (Menu → Extensions).

## Approvals need someone else

- An owner setting under Lancet Guard in Menu → **Extensions**: a guest cannot allow a risky call that their own message led to.
- Someone else has to.
- The owner always can.
