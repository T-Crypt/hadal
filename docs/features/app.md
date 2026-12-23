# HADAL features: Appearance and navigation

Themes, layout, the sidebar, the launcher, the menu, and the keyboard.

## Themes

- A theme changes the app's look and layout without a change to its code: a folder of CSS, fonts, images, and optional colors (`docs/extensions/themes.md`).
- Appearance has a **Theme** row above **Colors**: **Pocket**, the app's own look, **Lantern**, a calm, warm dark theme made for reading for hours, and each theme folder.
- **Lantern** uses warm brown-grey, warm off-white text, and a muted amber accent. It gives one readable column of about 72 characters, draws tool calls as one quiet line until opened, and sets your messages off by a quiet amber bar instead of cards.
- A theme stays when the colors change. One with colors of its own brings them when you choose it.
- The owner can **Duplicate** the theme or the colors in use into a folder of their own (in the data folder's `themes/`), **Edit with HADAL** (a session in the theme's folder, with a message ready that names the guide), and **Remove** one (its folder moves to `themes/.removed/`).
- Under them, the owner picks the theme's fonts under **Fonts for** _its name_: **Text font** (Geist, Inter, System Sans, JetBrains Mono, Fira Code, IBM Plex Mono, Iosevka, or System Mono), **Code font** (one of the monospace ones), and **Ligatures** (**Theme's own** goes back to the theme's own setting), with a preview.
- Each choice is saved into the theme, so everyone who uses it gets it.
- A theme that comes with the app shows its fonts, with **Duplicate to change**.
- Each save shows at once in every tab that uses the theme, without a reload, and a reload never flashes the app's own look.
- A theme loads only its own files.
- One that breaks a rule keeps its last good version, and the owner is told what and where.
- Each person chooses for each browser, guests too, and the owner can make the theme and colors in use the default for browsers that have not chosen.
- The launcher's Themes and `/theme <name>` choose themes as well as colors.
- A theme can bring a pair of palettes, dark and light, that follows the system's setting.
- Safe mode (`?noext=1`) loads no theme.

## Omarchy colors

- All of Omarchy's themes, from Tokyo Night and Gruvbox to Rosé Pine and the light ones, drawn from each theme's own `colors.toml`, in soft tiles: rounded windows and controls on 1px hairlines, soft shadows only on what floats, Geist for words and JetBrains Mono for code, paths, and numbers, with JetBrains Mono's own italic and the Nerd Fonts icons that prompts and tools print (bundled in `web/fonts/`, with Inter, Fira Code, IBM Plex Mono, and Iosevka for themes to name; `web/fonts/SOURCES.md` says where each came from).
- Light themes too.
- Menu → **Appearance** (or the **Theme** tile, the launcher, or `/theme gruvbox`) picks one under **Colors**, as well as a theme folder's `colors.toml` (any Omarchy theme folder dropped into `themes/` shows there).
- The mini-desktop cards in Appearance preview a theme on hover or keyboard focus, and leaving without choosing restores the saved theme.
- The new look grows as a circle from where you tapped.
- **Desktop** follows the Omarchy theme of the machine HADAL runs on: change your desktop's theme and the app follows within seconds, optionally with your wallpaper in the gaps.

## Sheets and controls

- Sheets have a 56px title bar on wide screens, a back chevron when opened from another sheet, grouped inset lists, round toggles, and segmented settings.
- On phones they keep their bottom-sheet grip and drag-to-close gesture.
- Text sheets have Cancel and the main action together at the bottom.
- All existing keyboard and back flows stay available.
- Buttons, fields, and search share the same rounded controls across the app.

## Tiled windows and motion

- On wide screens the sidebar and the session are Hyprland windows, softened: 8px gaps, rounded corners on a hairline, and a soft accent ring on the one under the mouse.
- Motion uses Omarchy's Hyprland curves: windows pop in at 87%, sheets and popovers rise a little as they fade in, and leave quickly, new messages slide in, and notices count down until they go.
- While HADAL works, the conversation shows what it does.
- Elsewhere a working session's square steps around and a small dot pulses (both hold still with reduced motion).
- Appearance can turn tiling off (no gaps, square corners, no ring), reduce motion (or follow the system's setting), or choose Fluid motion.
- Fluid motion makes sheets, menus, the launcher, and notices arrive on a spring and leave quickly over a frosted scrim; a tool group's first steps follow a step apart; a sent message lifts off; each new paragraph fades in; a pressed button springs back; and folding the sidebar morphs the windows.
- Text size: 13, 15, 17, or 20, or any size from 10 to 32 px in half pixels.
- Width: Comfortable (grows with a wide window), Wide, or Full. It sets how much of the window the conversation and message box take, per browser. Phones stay as they are. A long code block grows past the column, centered; a wide table grows toward the window's edge.
- Density: Comfortable, Compact, or Tight. It changes room between turns, inside message cards and activity groups, between lines, in session rows, around the message box and status line, in sheets and lists, and in the top bar; font sizes stay and touch rows stay a thumb tall.
- Lantern opens Floating (a corner window or phone sheet) or Board (its conversation in the session's place).
- Show HADAL's thinking while it works, and show the reply speed under the message box.

## The sidebar

- A rail and the session list beside it.
- The rail holds HADAL (which goes to the home screen), Sessions (which folds the sidebar to numbered sessions and unfolds it again, as Ctrl/⌘+B does), the tools (Peek tiles, where the server has them, lit while they are on; Running now, with how many sessions work; the subagents board, with how many subagents work or wait, and a red mark when one waits for you or failed and nobody has dealt with it yet; People; Providers, for the owner; Theme), and you.
- The list has Priority, Recent, Folders, and Archived (an icon) in a segmented switch.
- **Archived** loads 50 sessions at a time, newest first, as the list reaches its end. Its search covers titles, folders, and models on the server; extension words search only the archive pages loaded so far.
- The archive button in the list's head opens **Bulk archive**: it matches active sessions by idle days, folder, model, or words, shows the dry-run count and skipped busy/repeating sessions, confirms with **Archive N sessions**, archives in batches of 50 commits with per-batch progress, and reports the result. It only sets the archived flag and changes nothing else; Archived tab unarchive brings sessions back.
- Sessions grouped by day or by folder, in groups that fold.
- Pinned sessions on top (per browser).
- **Priority** (since 0.27.0) groups sessions by what they ask of you, not by when they ran, and has no Pinned group: pinned sessions go by their state.
- **Needs you** holds sessions with a call waiting for approval (the longest wait first), then failed runs not seen yet, then sessions with failed subagents nobody dealt with.
- Its tab and the rail's Sessions button carry a warning-colored count of them, and its head offers **Dismiss N failed** when more than one failed.
- **Ready to read** holds sessions that finished since this browser looked, that are marked unread, or that have new chat (newest first; **Mark all read** in its head, and a button on a row's hover).
- **Working** holds sessions where HADAL or its subagents work, a background command runs, or a request waits for a provider's limit (a clock pill says when it clears).
- **Quiet** holds the rest, folded at first.
- Each row is one line.
- A call's row has a **Review** button, which opens the call in the row (one at a time): the tool and its whole command, why the guard asks, and how long ago, with Deny and Allow.
- Allow shows only when the command is whole in the row (80 characters, one line), as on a peek tile.
- Otherwise Deny and Open.
- An extension's question can be declined from its row, or opened to be answered where it waits, a person who may not allow what HADAL did for someone else cannot allow it, and only people who can steer answer.
- After an answer the next call opens by itself with the focus on its Review, and the answered row glows in the group it moves to.
- An answer cannot be undone, and says so in a notice without Undo.
- A failed run's row has a ✕ that dismisses it (the run counts as seen, like opening it) and a failed subagent's ✕ deals with it, as the subagents board does.
- Dismiss and Mark all read say so in a notice that undoes them, except a subagent's dealt-with failure.
- The open session's row stays in its group while it is open, though opening it reads it, and moves when another session opens.
- Needs you shows six rows and a **Show N more** button.
- A search lists the matches, as on the other tabs.
- The tab a browser starts on is the one it kept (Recent when it kept none).
- Each session is one line. A square in its folder's color shows its state: stepping quadrants while HADAL or its subagents work, two bars while a call waits for you, a cross when its run failed, solid when it finished since this browser last had it open or is marked unread, and hollow once read or never run.
- Its title is semibold with new chat, when marked unread, or when open; the open one sits on the accent's soft fill.
- On the right: a small pill with ⑂ and how many subagents work there (or failed with nobody dealing with it yet, in red); who else is there; a pulsing dot while HADAL works or a needs-you pill while a call waits; a dot for new chat (or a session this browser marked unread); and how long ago.
- Its folder and model are in its tooltip.
- Hover a row to archive, pin, or mark it unread.
- On a touch screen, hold a finger on it (the row shows the press, and moving the finger scrolls instead) for a sheet of its actions.
- With a mouse, right-click a row for the same actions in a small menu at the pointer (Shift+right-click keeps the browser's own menu, and Ctrl+click on a Mac still selects).
- They are: open it in a new tab, copy its link or its folder's path, rename it, fork it (a new session with its whole history, through HADAL's latest finished reply), start a new session in its folder, share it (an invite to only that session), pin or unpin it, move a pinned one to the top or bottom of the pins, mark it unread or read, extensions' actions, select it, and archive or unarchive it.
- Pinned sessions keep the order they were pinned in, or moved to.
- Marks are per browser, like pins (a session's square counts as read here when this browser opens it, or has it open in sight as its run ends; a failed run's cross stays until its next run starts, and a restart forgets it), and opening the session clears its mark.
- The session's menu marks the open one unread and goes back to the list.
- A session that another one started (Agent Teams) shows under it, with a branch line to it, as deep as they go (up to three steps of indent, so a phone's list keeps its room), and the numbers (Alt+1…9, the folded rail) follow the tree.
- A pinned one stays among the pins, and in Folders one in another folder stays in that folder's group.
- A session with linked sessions under it has a pill on its right with how many and a chevron: a tap folds them away under it, and again shows them.
- A fold holds in that browser across reloads, a folded row shows a dot when one under it waits for you or failed, and a search shows every match, folded or not.
- Someone who cannot see the session that started one sees it as a session of its own.
- A session moves up the list when it is renamed, gets a message, or HADAL starts work there for any other reason (a scheduled message, a subagent's report, a message sent again after a restart), so the one that ran last is on top.
- Archiving says so in a notice that undoes it.
- Ctrl/⌘+click selects sessions, Ctrl/⌘+drag selects every row it passes (the list scrolls at its edges), and Shift+click selects a run.
- On a touch screen, after **Select**, taps select more rows or let them go.
- A bar under the list archives, unarchives, or pins them, and Esc (or back, after Select) lets go.
- Archiving does not move a session in the list, so one brought back returns to where it was.
- Drag its edge to resize the list (to 40% of the screen at most), or fold the sidebar to the rail with numbered sessions, like Waybar's workspaces.
- Appearance → **Switch sessions with → Tabs** (off until you turn it on, in each browser) also puts the first nine of those sessions in a strip of segments above the top bar, each in its folder's color: the open one fills, one that works pulses, one that waits for you shows in the warning color, and a tap opens it (the open session takes the ninth place when it is further down the list).
- Choosing Tabs folds the sidebar to its rail, and Sidebar unfolds it.
- Ctrl/⌘+B still folds and unfolds it either way.
- On a phone the strip is the bars alone, and the top bar names the open session.
- A rail with more buttons than room (a short window, many extensions' buttons) scrolls as a whole, and its numbered sessions on their own, up to a third of the window.
- Each fades the edge where more is.
- On phones the drawer and the list with no session open have the same rail.
- On wide screens with no session open, the home screen shows a fastfetch-style summary, buttons for a new session, the launcher, and Appearance, and the sessions to jump back into.

## Your own layout

- Appearance → **Top bar buttons**, **Status line items**, **Places**, **Message box buttons**, and **Under HADAL's answers** list what shows in each place, the app's own and extensions' alike: a switch shows or hides each one, arrows move it, and **Reset** goes back to the defaults.
- The menu, More under an answer, Lancet Guard, and the connection's warning always show.
- Saved in each browser, so a phone and a desktop can differ.
- Extensions can arrange these too (`pocket.arrange`), and what you choose wins.

## Peek tiles

- Off until you turn them on: the menu's **Peeks** tile, Alt+P, `/peek`, the launcher, or Appearance switches them on or off in one step, and so do the rail's **Peek tiles** button and the tiles button in the top bar, which shows wherever its pane is 480px wide or more (while off, it has a dot when another session waits for you).
- Other sessions' live work shows beside the one you are in: one tile per session that is working, waiting for an approval, has subagents at work, finished since this browser last had it open, or is pinned, plus the one you just left.
- Each is a card with the session's folder square, title, and path, its last three lines (what was asked, what HADAL said, its tool calls and how they went, each in two lines at most, with a mark for who or what said it), the subagents at work there, and a footer with its state in words.
- It changes at most once a second, and only its square moves while the session works.
- Its subagents at work get a line each: the state square, the name, and what it does this moment (the call it runs, the one it waits to allow, or its words), from its own peek.
- A tap opens it.
- Those waiting for an approval come first, and a tile shows three at most (the strip one), so it stays a glance however many work: **N more** opens the subagents board at the first one left out.
- A subagent's call waiting on its session's tile says which subagent asks, and in the column the footer says when only subagents keep the session working or waiting ("3 subagents working").
- Click a tile to open its session.
- The one you leave takes its place, so the tiles stay put.
- Allow or deny a waiting call right on its tile, which shows the whole command and why the guard asks.
- A command that does not show whole offers Open instead of Allow, which goes to the conversation it waits in.
- The ✓ on a finished one marks it seen.
- On wide screens the tiles are a column that slides in where People and the Browser panel dock when neither is open, with **▲/▼ N need you** at its edge for waiting tiles out of view.
- Narrower screens (and wide ones with a panel open) get a strip under the top bar that swipes sideways.
- Only the tiles on screen are live: once scrolling settles, the tab tells the server which, and the rest keep their last lines (their marks stay current from the session list).
- A tab in the background keeps none live, and with tiles off nothing is sent at all.
- Peeking is not being there: it does not show you in the session's people.

## Launcher

- Ctrl/⌘+K (on a touch screen, the **Launcher** tile among the places, or the ⌘ button in the session search) opens a rounded search window for sessions, actions, and themes, with fuzzy matching.
- Search-type pills sit above grouped results with folder-color tiles, action icons, or four-color theme swatches.
- The selected row has a soft fill.
- **All**, **Sessions**, **Actions**, and **Themes** select the search type without clearing your words.
- `>`, `@`, and `#` still work.
- All starts with six recent sessions.
- **Show all** searches every active session and the archive pages loaded so far; the Archived tab searches the whole archive on the server.
- Result counts show when a list is capped.
- Titles and folder or command details highlight matches, and sessions show their current, working, waiting, or archived state in a pill on the right.
- Arrowing onto colors shows them at once.
- Enter keeps them, Escape goes back.
- A theme that changes the look shows once chosen.
- Arrows, Tab/Shift+Tab, and PageUp/PageDown move the selection.
- Enter opens it.
- **Close**, Escape, a tap outside, or Back closes the launcher.
- Each opening starts with a fresh search and a focused input, even when it reopens during its fade-out.
- On a phone it is a sheet from the bottom edge, like the app's other sheets: drag it down to close it.
- The launcher's menu and help list `--socket PATH` for a reverse proxy on the same machine: it starts no tunnel and shows the sign-in path to open at the proxy's address ([running.md](../running.md#behind-a-reverse-proxy-on-a-unix-socket)).
- On a touch screen it opens without the keyboard, so the results stay in sight.
- A tap on its search brings the keyboard up.

## The menu

- The top bar's **⋯** opens a 360px popover below it on wide screens, and a bottom sheet on phones.
- Three columns of rounded place tiles open Files, Changes, Browser, Artifacts, Chat, Find, Launcher (on touch screens), Branch, Lantern, and Peeks when available.
- Badges show counts or news, and open places are tinted.
- Session actions, Subagents, and App rows have right-aligned hints and separate groups.
- App includes **Keyboard shortcuts** (`?`).
- Arrows, Home/End, and Tab move through the controls.
- Esc, Back, Close, or a tap outside closes the menu.
- Back from a sheet it opened returns to the menu.

## Keyboard

- Alt+1…9 jumps to a session (hold Alt to see the numbers), Alt+↑/↓ goes to the previous or next one, Alt+N starts a new one (where Ctrl/⌘+1…9 starts it in a favorite folder), Alt+B opens or closes the browser, Alt+E the Files tile, Alt+T turns Show thinking on or off, Alt+V starts or stops dictation, and `?` lists every shortcut.
- On a computer, a session opens with the caret in its message box, ready to type.
- On a touch screen it waits for a tap, so the keyboard does not cover the conversation, and on a Mac a session opened with Alt+1…9 or Alt+↑/↓ leaves the box alone, so the next Alt shortcut still works (Option types characters in a box).
