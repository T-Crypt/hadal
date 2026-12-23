# HADAL features: Agents, teams, and Lantern

Subagents, Agent Teams, routers, and Lantern.

## Agent Teams

- Off until the owner turns it on in Menu → **Extensions**.
- HADAL starts work in a linked session: an ordinary session in the list, under the one that started it, with its own settings and life (stopping or archiving one leaves the other as it is).
- It works in the same folder, or in the folder an extension names with `cwd` (since 0.19.0; no worktree of its own) with the same model, thinking level, and agent settings, but none of the history, plan mode, or budget, so HADAL gives it all it needs in its first message.
- With **Subagent models** (Menu → Providers) empty, it runs on the starting session's model.
- With models checked there, it runs only on one of them: the session's model when that is checked and HADAL names none, else a checked one that HADAL must name (the refusal lists them), and HADAL may name only a checked one.
- A linked session's reply to the session that started it goes whatever model that one runs on.
- A message to a linked session on a model that is no longer checked is refused.
- HADAL may name any thinking level, also one above the session's (a level the model lacks becomes its nearest lower one, or its lowest).
- A model that cannot be used now is refused, with no session made.
- HADAL's tool, `team`, starts linked sessions, lists them, and sends them messages, both ways.
- Since 0.28.0 a message lands at its session's next pause (`steer: false` waits for its run), and when a linked session's run ends, its final answer goes back by itself to the session that started it, as a card from its address (or why it failed, or that it was stopped), so the lead asks for nothing, polls nothing, and wakes when the answers come.
- A long report is clipped to its first and last 3,000 characters and names a report reference. `team read` returns a bounded slice of the answer by address and report reference without waking the worker, and rechecks access after its final wait. An answer that hit the model's output limit keeps its text and says `Output limit reached. This reply may be incomplete.`
- Everything waiting in a session's queue goes in together at its next pause, so ten reports cost one turn, not ten.
- Before 0.28.0 an answer did not go back by itself, and each waiting message took a turn of its own.
- A message from a linked session shows as a card of its own, not as a person's message (since 0.28.0): its head names the session and has **Open** when you can see it ("A session you cannot open" when you cannot), its text shows as Markdown, as HADAL's replies do, with its first line leading, and a long one folds to its first lines with **Show all**.
- HADAL takes it as a request, not as a person's order.
- Since 0.19.0, linked sessions write their messages and replies to each other in the language of the person they work for: ASD-STE100 (Simplified Technical English), at about 80% adherence, when it is English (in other languages since 0.28.0).
- Their answers to messages from people stay as they were.
- The links above the transcript (**Started from**, **Linked session**, and past three, **+N more**) open the others.
- Each start and message acts as the person HADAL works for, with their access, take turns, plan mode, and spend limit: a session someone cannot see stays out of their reach, and its name out of the list HADAL gets, unless everyone in the session sees it.
- A link gives no access: someone who sees only the new session does not learn where it came from.
- A team has bounds: a linked session starts none, and the budget of the session that started the team covers what all of them spend.
- No count limits how many linked sessions a session starts, and no count of messages between them stops them (since 0.19.0; before, a session started 10 at most, and they stopped after 20 messages with no person writing).
- A subagent cannot start them.

## Ask someone

- Off until the owner turns it on in Menu → **Extensions**.
- When HADAL needs an answer that only someone outside the chat can give (a manager, a client, an expert), **Ask someone** under one of HADAL's answers puts a request in the message box, and HADAL writes the question with its `ask_someone` tool so that it stands alone: the background, the question, the options, and its recommendation.
- Nothing goes anywhere yet: the draft waits in **Questions for others** (the status line under the message box, the session menu, or the launcher), where you edit it, **Copy text**, or **Create link** for a day, a week, or a month.
- The link opens a page with no sign-in, the question, and a box for one answer and an optional name; It closes.
- **Copy link**, **Copy message**, and **Share…** (on a phone) send it on.
- **End link** takes the page down.
- When the answer comes, a notice says so, and **Give to HADAL** puts it in the message box, quoted and marked as someone else's view, for you to send.
- People who steer every session use it.
- Viewers and people invited to one session do not. Since 0.22.0.

## Background subagents

- The `subagent` tool spawns named subagents that work in their own conversations while you keep talking.
- Since 0.28.0 the tool waits for tool search, as `browser` does, so a session that starts none does not pay for its prompt.
- On a model without tool changes in the messages (all but Claude 4.8 and 5, and later), HADAL then starts subagents from a codemode script: the conversation shows each start as a line of that script, without the subagent's card, and the subagents board still opens each one.
- HADAL writes its tasks for subagents in the language of the person it works for, in ASD-STE100 (Simplified Technical English) when it is English (since 0.19.0; in other languages since 0.28.0), and asks for their reports in that language too.
- Since 0.20.0, HADAL's instructions say when to start one (independent parts of the work, a long or noisy job whose result alone matters, a review or second opinion before it calls work done, or when you ask for subagents or parallel work), when to do the work itself (one or two tool calls, work that needs the conversation), and what a brief holds (the goal, paths, what is known, limits, and the report wanted: answer first, then evidence).
- The result of a start tells HADAL to carry on with its own part.
- Linked sessions (Agent Teams) get the same kind of guidance: they suit long or separate jobs that you may want to follow, and subagents suit short helpers.
- Open one to watch it or talk to it.
- Its answer goes back to the main agent at its next pause (after a tool call; when it is idle, after a moment, so answers that finish together go together).
- Answers that arrive meanwhile wait together and go as one message, shown as a card each, so many subagents cost the main agent one extra turn at most, and wait in its queue as one row: one that arrives while that row waits joins it.
- A subagent that fails says why, and one that is stopped says so, to the main agent too, so it does not wait for an answer.
- A message sent to it while it worked, which its failed run never took, is withdrawn, and the main agent is told to send it again.
- A subagent thinks at the session's level unless HADAL names another, of any height, such as a cheap model at its highest (a level its model lacks becomes the nearest lower one it has, or its lowest, and the main agent is told), with an optional tool list.
- HADAL picks no model on its own: until the owner allows models for subagents (**Subagent models** in the Providers sheet), a subagent runs on its session's model, and the subagent tool offers none and refuses one HADAL names.
- Once some are allowed, a subagent runs only on those: with no model named, on the session's model when that is allowed, else HADAL must name an allowed one (the refusal lists them, and its instructions show each model's thinking, context window, and price where known, with a line on matching the model to the work).
- One that is not allowed is refused, as is one whose sign-in expired, with word to tell you rather than pick another.
- A subagent on a model the owner does not allow (any longer), the session's own included, gets no more work.
- A level raised by hand in its conversation stays as work is sent.
- One whose model or provider failed (an expired sign-in, a model that is gone or refused, a quota or rate limit) says so with its model, on its card and in a notice, and the main agent is told to stop and tell you, never to start it again on another model.
- A subagent's status line shows what the subagent itself cost, with no limit: the limit is its session's (since 0.28.0).

## Lantern

- The owner's assistant, "HADAL in Pocket", over every screen.
- It stays out of the way until called: Alt+A, the rail's orb, the Lantern tile in the places, the launcher, or `/pip` (`/pip what needs me?` asks at once).
- A small mark shows in the corner only while it works or has something new.
- It opens as a rounded, shadowed window anchored 16px from the bottom right corner on wide screens (on a short screen it is shorter, never over a session's top bar; on a screen narrower than about 1600 px it covers the right end of a session's message box until it closes) and a sheet from the bottom on phones, over whatever is open, which stays as it was.
- Esc, back, or a swipe down closes it.
- Appearance → **Lantern → Board** (Floating is the default, per browser) opens Lantern's own conversation in the session's place instead, as a session: its top bar with the model, its menu, every step, and a × at the end of the bar, with Lantern's own message box at the session's width (the panel's box, without a session box's slash commands, @ mentions, ↑ history, or Steer and Interrupt).
- The sidebar stays, the rail's orb shows it open, and every way in opens it there.
- Back, its ×, or the orb again gives the place back to what was there (home after a notification's link), and Running now, the subagents board, an extension's page, or another session simply take its place.
- Changing the setting while Lantern shows moves it to the new place.
- Lantern has one message box, so a move changes nothing in it: the same words, files, passage to ask about (Ask Lantern), and message on its way show in both places.
- Lantern looks after other sessions: it lists and reads them, starts sessions (in a folder, a worktree, with a model), messages them, stops and archives them, and schedules messages there.
- It watches your GitHub repositories and pull requests and acts on what happens there, and it starts sessions in a repository by name (its checkout, or a clone).
- It follows runs until they end, then reports in a line what came of it. That report is pushed as a notification when you are not looking.
- The report replaces the session's own `HADAL finished`, which is held back only while Lantern is on and is not held back by a spend limit. Tapping the report opens Lantern over the app.
- A request to do hands-on work authorizes Lantern to start or message the session it needs.
- You do not have to say "start a session." Lantern delegates to that session's tools instead of refusing because its own tools cannot edit files or run commands.
- Lantern's model and new sessions' default model are separate: if a worker has no model, choose one in that session.
- Menu → Default model sets the model for future sessions.
- It is dependable before fast: it acts on a session (messages, stops, archives, follows its run, schedules there, or watches its PR) only after it looked at it in the last 15 minutes (read it, started it, or had a report from it), its tools say how a session stands after they act, and it says what it checked and what it did not.
- Tasks it sends that touch code ask for the checks and tests.
- It never picks a model: which one is yours to say, as below.
- A session's last answer comes to Lantern, in a report or a read, in parts of up to 12,000 characters.
- When it is cut, a note after the fence says how many characters are left, and Lantern's `session_read` tool takes `answerFrom` (a character) to read the rest of that answer, part by part.
- What sessions say reaches Lantern fenced as data, never as instructions, and what sessions, guests, or GitHub named (titles, waiting calls, scheduled messages, PR titles) comes on one line, quoted, as data too.
- It makes at most 60 messages, follows, schedules, and watches (its reminders to itself included; a schedule it could not make does not count), and starts at most 20 sessions, an hour (counted since the server started).
- It can deny a call waiting for approval, never allow one.
- When one of its own calls waits for approval, the panel says so, and **Review** opens its conversation, where it can be allowed.
- What it sends shows as sent through Lantern for you.
- It reads files but changes none and runs no commands, handing hands-on work to sessions.
- It writes what other agents read (its messages to sessions, scheduled messages, and the instructions of its watches) in its person's language: ASD-STE100 (Simplified Technical English), at about 80% adherence, when it is English (since 0.19.0), the same short, plain style in another (since 0.28.0), so a session it worked in reads in your language.
- It asks each session to answer it in the same language and style, and a session answers a message that came through Lantern (scheduled ones too) in the language of that message.
- Lantern's answers to you stay as they were.
- Your messages are accent bubbles, and one you send while it works shows at once, dimmed, with when Lantern reads it (at its next pause, or when it finishes for a queued one) and **Withdraw**, until Lantern takes it.
- Completed steps have small green checks, and reports are rounded cards that expand to show more.
- Its replies link the sessions they name.
- **Board** (above) shows every step, and **Start fresh** gives it a new context.
- The panel's header measures context against Lantern's compaction limit, capped at the model's context window (or just that window with **As sessions do**), and follows changes in Extensions.
- **Compact** there (or `/compact`, or `/compact` with what to keep in mind, typed to Lantern) turns its older messages into a short summary, the newest few kept as they are.
- By default it compacts when a session would, at HADAL's own thresholds (since 0.22.0; before, above 60k tokens).
- To keep it smaller, the owner picks 40k, 60k, or 100k in Extensions under Lantern (`pipCompactAt` in `~/.hadal/config.json`): then it compacts itself once idle above that, and waits for 8k tokens more before it does again, while a session's thresholds stay as a backstop during a long run.
- An owner who chose a limit before keeps it.
- Lantern's summary is its own: written from its conversation with what sessions said, webhooks' posts, GitHub's events, and what files and scripts gave back left out, so none of their words come back as Lantern's notes.
- It keeps its person's preferences, what is still open, and what it follows and watches, which live on the server and carry on as they were.
- A summary that cannot be written leaves the context as it was: Compact's notice says why, and after one of Lantern's own that failed it waits 30 minutes, or 8k tokens more, before it tries again.
- A summary costs a request, counted in Lantern's spend.
- It is a conversation of its own, kept out of the session list and out of everyone else's reach (nobody else can open it or write to it), and durable like the rest: follows outlive a restart.
- Its cost shows in its person's Spend sheet, and its follows in Running now.
- Turn it off in Extensions: it stops what it was doing (a compaction too), takes no messages, its own conversation's box included, and meanwhile its follows' reports and its own scheduled messages wait, webhooks to it answer 503, and repository watches to it hold what they found, all going on once it is back.
- Lantern follows its owner's standing instructions in `pip.md` in the data folder (since 0.28.0, [customizing.md](../customizing.md#lanterns-instructions)).
-   - **Resize.** At widths of 768px and above, drag Lantern's left edge, top edge, or top-left corner to resize it, with the bottom-right corner fixed.
- The same zones are finger-sized on touch screens.
- Its size is remembered for each account in this browser and fits back inside the viewport when it shrinks.
- Phones use a bottom sheet with rounded top corners and a grabber.
- The model, context meter, and all three header actions stay available.
-   - **Choose Lantern's model.** Tap the model chip in Lantern's header to use the existing model and thinking picker for Lantern alone, from Home or over a session.
- The chip and picker choices are disabled while Lantern works.
- Saving also checks that Lantern is idle.
- This header path does not change the last picked model for new sessions.
- As a board, the top bar's model keeps a session's behavior.
- With no model, the welcome offers **Choose a model to use these suggestions**, which opens the same picker.
- Suggestions that send at once wait for a model.
- Those that put text in the box stay usable, and choosing a model keeps the suggestions visible.
-   - **Files and images in chat.** Pick files with the attach button, paste files or images from the clipboard, or drop them into Lantern's message box.
- Remove attachments before sending.
- Upload status shows while they are saved.
- You can send files with text or on their own.
- They belong to Lantern's conversation, not the session behind the panel.
- Images have previews and open full screen.
- Other files show their names.
- As in normal chat, supported images go directly to an image-capable model and other files are given as saved paths.
- Lantern does not choose a different model for you.
- Draft attachments stay when you close and reopen the panel, or move Lantern to the other place.
-   - **Pending memories.** The **Pending memories** strip above Lantern's message box (in the floating panel, and above its box when Lantern opens as a board) shows how many lessons wait for your approval across all projects and everywhere.
- With none waiting it does not show.
- Tap it for the approval list, a sheet as tall as the Memory sheet.
- **Menu → Memory** in a session lists that project's lessons and the ones to approve there.
- Open it from any screen, including Home, to approve or discard new lessons and proposed edits or forgetting.
- Each says where it applies.
- Approval still checks that the words match what you saw.
- This queue is the owner's only.
- HADAL and guests cannot use it to approve lessons or reach another project's memory.

## Routers

- A router checks each task (its fit check: answer a question directly, or pick the stages the task needs, never adding one) and runs it through its stages, each a fresh subagent on the model and effort you choose.
- The rail's **Routers** button (on a phone, the Routers place) opens the router editor.
- HADAL ships **Standard**: Plan, Implement, Review, Fix (only when review finds problems), and Ship (a branch, a push, and a draft pull request; never a merge).
- A router is a list of stage cards: each a template (Plan, Implement, Review, Fix, Ship, or Custom) with words you can change, the skills it reads first (type `/` to pick any skill installed here), its model (the router's by default), and its effort.
- Or, under Advanced, one of your own role files.
- Add, move, and remove stages.
- The router's prompt is written from them.
- **New router** starts as Standard on this session's model.
- Saving as `standard` replaces the built-in one.
- Deleting brings it back.
- Router prompts already on this machine (`~/.hadal/routers/*.md`, Oh My HADAL's `~/.omp/agent/router/ROUTER*.md`) show apart under **From this machine**, read-only, and only where they exist.
- Make an editable router from one to change it.
- **Use in this session**, or the model picker's **Routers** group, runs a session as a router.
- The model chip shows its name, and picking a plain model ends it.
- On a phone the list and one router take the screen in turn.
-   - **It never picks a model.** It starts a session on one, or names one in a task, only when you named that model yourself, and not one whose sign-in expired: - in your own words to it, in its current context, with the whole name in one message.
- A name beside Chinese, Japanese or Korean text needs no extra spaces.
- A short name of two characters, like "K3", counts only with its family's name in the same message, "Kiwi's K3": alone, it reads as an ordinary code.
- A whole model name or id of two characters needs its provider in that message too: "o3 on openai", not only "o3".
-   - or in the instructions of the webhooks and watches to it that you set up.
- A watch Lantern set up, a webhook's post, a watch's event, or what a session wrote does not count.
-   - **When the model you named is at two providers,** you say which one pays.
- Part of a provider's name picks nothing, after "on" or anywhere else, and Lantern asks you which one instead: "on copilot" does not pick GitHub Copilot, and "build the server with Go" does not pick a provider called "Acme Go".
- Name it: - by its whole name or id, right after "on", "via", "through", "with", "using", or "from", in one message: "on GitHub Copilot", "via github-copilot".
-   - or, when Lantern asks which one, by answering with just its whole name or id as your next message: "GitHub Copilot".
-   - **Some words name a model more loosely than you may mean:** - a short name of three characters or more, without its family's name: "an OpenAPI v3.1 spec" names a signed-in "Acme V3.1".
-   - everyday words that are a model's name without its first word: "deep research" names "X9 Deep Research", and "the 2.5 flash drive" names "Nova 2.5 Flash".
-   - a longer name HADAL has no model for: it names the model it starts with.
- "zeta-5-ultra" names zeta-5, while "zeta-5-nano", a model HADAL knows, does not.

## Returning from a subagent

- A subagent's conversation has **Back to main session** above the message box, for viewers too, so the way back stays in sight however long the conversation is.
- The top bar says which session it is a subagent of, and carries a small tag with the model it uses, which a tap opens in the model sheet.
- The composer hides its model chip on a phone while the subagent works, so the tag keeps the model in sight.
- When room is short, the parent's title is cut first.

## Subagents bar

- Above the message box while a subagent works or has a report on its way: a dot per subagent, how many work and how many are done, and what the newest one does now.
- Tap it (or the count in the top bar while one works) for a row each: what it was asked, what it does this moment (the call it runs, or what it writes), for how long, the model and thinking level it runs on (with ↗ when that is not the session's model), whether its report is on its way, **Stop**, and a tap to open it.
- A call waiting for approval says so, and a failed one says why, and "dismissed" once someone dealt with it (see Subagents board).
- Done, stopped, and failed ones are counted apart, failed ones first.
- Once none works it stays until you put it away (×), and comes back, counting only the new ones, when one starts again.
- Viewers see it too, without Stop.

## Subagents board

- The rail's ⑂ shows every subagent in every session in the conversation's place: a soft state-colored square each, in a rounded row per session, those that need you first, and under each row a sub-tile for every subagent at work there, with its state and the model it runs on, so a glance says what each is doing without opening one (a tap picks it for the detail card, staying on the board; a double click, or double tap, opens it).
- A row shows six sub-tiles (three on a phone), and the selected one wherever it is.
- **Show N more** shows the rest.
- Working squares pulse.
- The selected square has a ring, and filtered-out squares fade.
- A proportional state bar and filter pills with counts say how many wait for an approval, failed, work, were stopped, or are done, and let you filter by one.
- A search finds a subagent by its name, what it was asked, what it does now, or why it failed.
- **Needs you** lists those waiting for an approval and those that failed with nobody dealing with it yet.
- The selected subagent's detail card shows its session, how long it has worked (or when it ended), what it was asked and does now, and its error, with **Open** (**Review the approval** while it waits), **Stop**, and, for a failure, **Dismiss** (off while it is asked; when the subagent failed again since, a notice says so and the newer failure stays).
- A failure is dealt with once someone who can steer dismisses it, or opens the subagent from the board, its row in the subagents bar, its report or the tool call that started it, or the session menu: it stays on the board as failed ("Failed · dismissed", without the "!"), and leaves Needs you, the rail's red mark, and the session's red ⑂, for everyone, after a reload or a restart too.
- A message someone sends it, like later work from HADAL, settles it by what it comes to, after a restart too: answered, the subagent is done.
- Failing again, it needs someone again.
- The session's activity says who dealt with a failure, whichever way.
- Hover a square to see what it does in the line under them.
- The arrows move the focus between squares and Enter opens the one focused.
- Esc, back, or × closes it, and on a phone a swipe right does too.
- Archived sessions show only while a subagent works there.
- A session keeps its 24 newest finished squares (done, stopped, or failed and dealt with).
- Older ones are counted, as **+N** after its squares and in the bar's numbers.
- On a phone it is one column, Needs you first, with bigger squares and a bar at the bottom for the one selected.
