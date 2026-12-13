# HADAL features: The conversation and your input

Messages, replies, dictation, uploads, and the phone.

## The conversation

- A column of turns, made for phones.
- Your messages are cards with the sender's avatar (the accent for yours, the sender's color for someone else's), who sent each and when.
- HADAL's replies are plain prose at Appearance's text size, streamed as they come (lists keep a quiet marker column; code, tables, and rich blocks are rounded cards).
- The **Message time** item under completed replies shows the time, with the date for earlier days, and can be hidden or moved in Appearance → Layout.
- What HADAL does between its words, its thinking and tool calls, folds into one line that says what it did and for how long (for example, `Thought, searched, read 2 files, ran 1 command · 18s`).
- Open it as a card for a timeline: one line per call, with a mark for how it went (done, failed or denied, waiting for approval, running, subagent, thought) and what it came to (lines added or removed, lines read, matches, tests passed, an exit code, needs approval).
- Tap a line for its input and output, with the diff viewer's diffs for edits and live output for bash.
- The newest turn's groups are open and earlier ones closed, unless Appearance's **Keep activity folded** (off by default) keeps them on their line until you open one.
- A thought alone still follows Show thinking.
- An approval is a card at the end of its turn (the command, the reason, Deny and Allow; once answered, the call's line says who allowed or denied it), and while HADAL works one line, a pulsing dot with the state in the accent (the warning color while it waits for an approval), says what it does (thinking, working, waiting for an approval, retrying) and for how long.
- With **Show thinking** on in Appearance (or Alt+T, or the launcher), the current thought shows above that line as it streams, and the thoughts in the conversation show their words once written (a thought alone in its group opens, and one on a timeline opens its step).
- A chevron before the line's dot folds the live thought away, and again brings it back.
- Alt+T shows a short on/off notice, even while HADAL is idle.
- During tool calls the latest thought stays.
- A new response clears it until the model shares new thinking.
- Models that share none say so, rather than showing an old thought as current.
- A fold holds in that session, also over a reload, until you open it again.
- The setting is off until you turn it on, in each browser, and while it is off or folded the live thought is neither selected nor drawn.
- The reading area follows new words until you scroll up in it, and follows again for each new thought.
- While HADAL works, **Steer**, **Queue**, or **Interrupt** beside the model chip says whether a message steers the run, waits for it to end, or stops the run at once (the tool call too) and is sent first, while the queued messages stay in order with their senders and modes.
- **Stop** stops the run and holds the queued messages (since 0.28.1): a bar above the message box says how many, **Send** sends them in their order as the people who wrote them, and **Show** lists them, each with **Edit** for its sender and a × to withdraw it (anyone their own, the driver anyone's), while subagents' reports, and Lantern's queue, are still withdrawn.
- Interrupt goes back to Steer after one use, or when HADAL stops before it was used, while Steer and Queue stay as chosen.
- Ctrl/⌘+Enter sends a message the other way while HADAL works (queued when Steer is chosen, steering when Queue is) and leaves the choice as it was, and on Interrupt or with nothing running it sends as Enter does (since 0.28.0).
- Queued messages can be withdrawn.
- Your own queued message, tapped open, can go back into the message box to change (Edit: its words above what you were typing, on their own line, with its files), move to Queue or Steer until HADAL reads it, or go now as an Interrupt (a second tap confirms; `CONFIRM_INTERRUPT` in `web/composer.js` turns that off).
- Those actions sit in a quiet row at its right (since 0.28.0). An Interrupt stops the run and sends only that message; every other queued message, from everyone, stays queued in order with its sender and mode, and a restart loses or repeats none. Subagents' reports stay queued too.
- With take turns on, moving one to Steer or Interrupt waits for your turn at the wheel, as sending does.
- Stop (or Esc twice) stops the run.
- A run stopped in the middle of a tool call ends with a "Stopped." line under its card.
- A session you go back to shows at once where you were in it, as this browser tab kept it, and what came while you were away rises in: at the bottom the conversation glides up to it, and scrolled up the row you read stays where it is.
- With Appearance's **Wait for updates** (off by default), a session that changed while you were away shows only once its updates have come (or after 2.5 seconds).
- Scrolled up, a round button above the end of the message box goes back down to the newest message.

## Getting around on a phone, with one hand

- Back (the swipe, Android's back button, the browser's) goes back to where you were: it closes what opened last (a sheet, the menu's next sheet back to the menu, a file back to the Files tree, back to Changes when the file was opened from there, the Files tile or the Browser panel, the drawer) before it leaves the session, and leaving goes to the session before or to the list, scrolled and searched as you left it.
- A session opened straight away (a link, a notification) has the list under it, so back does not leave the app.
- What you use most is a thumb's reach from the bottom edge: the button beside the message box (or a swipe up from it) opens the places, a short sheet of big tiles (Files, Changes, Browser, Artifacts, Chat, Find, Branch, Peeks) with the session menu below them.
- On the conversation, swipe left for Files and right to go back.
- In Files, swipe right to go back.
- Each swipe shows a mark that lights when letting go will act.
- The top bar leads back to the list (counting other sessions that wait for an approval) and keeps only the buttons with something to say.
- Every control is a thumb's size on a touch screen (small ones, such as a code block's Copy or a reply's Pin, keep their look and take a wider tap).
- A tap anywhere on the message box, off its one line of text, still goes to the text.
- A quick second tap does not land on whatever just slid in under it.
- Tables in replies scroll sideways instead of crushing their columns.
- A diff's header keeps the file's name on a line of its own on a phone.
- The command a peek tile asks about opens its session when tapped.
- The Files tile and the browser slide in as screens of their own and slide away on back, a file slides in over the tree, and the browser's tools sit on their own row under the address.
- Drag a sheet down, or the drawer left, to close it.
- In an iPhone home screen app, which has no back gesture of its own, swipe in from the left edge to go back.

## Reply to a passage

- Select words in one of HADAL's replies, on a phone or a desktop, and a **Reply** button appears by the selection (below it on a touch screen, where the system's menu sits above).
- It puts the passage in a quote strip above the message box (tap × to drop it).
- The next message goes to HADAL with the passage first as a Markdown quote (up to 1,500 characters), and shows in the conversation as a quote block above your words.
- With Lantern on, Lantern's orb (**Ask Lantern**) sits beside **Reply** in the same pill: it opens Lantern with the passage in a quote strip over its box, ready to type (as a board, Appearance → Lantern → Board, the quote strip of the board's message box).
- Your message goes with the passage quoted first, and shows with it as a quote block.
- Lantern also gets, unseen by people, which session the passage came from (its number, title, and folder: `about` on the submit request, a `<pocket-context>` part after the message that no view or resend shows), so it can read that session for more.
- In Appearance, **Reply to a passage** and **Ask Lantern about a passage** (both on by default) each turn their own button off in that browser.
- With both off, nothing shows.

## Folded inputs

- An extension can send a message the conversation shows as one line: a short label, and a summary when the message has one.
- Tap the line to read the message.
- Tap the message for its sheet, where **Show**, **Fold**, and **Hide** choose how every input of that kind shows in this browser: as a message, as the line (the usual choice), or hidden until Find jumps to it.
- A hidden message still starts its turn.
- An extension's browser code can pick one for you until you choose.
- The queue shows the same line.
- Export keeps the whole message in a folded block.
- Find searches the label, the summary, and the whole message, however long.
- Copy text copies all of it.
- An input the extension stored as its own kind is not a message you can send again.
- Peek tiles and Lantern show the one line.
- The model still reads the whole message. Since 0.28.0.

## Drafts on a shared browser

- Message drafts, folded pastes, and uploaded files stay with the person signed in, across reloads and Back.
- Signing out clears them and resets other open tabs.
- Theme and layout stay as they were.
- On Back, a cover checks who is signed in.
- Retry checks again if the server cannot be reached.
- Old unscoped drafts are discarded.
- Lantern keeps text across reloads, but its files only while the page stays open.

## What you sent before

- ↑ in the message box goes back through what you sent from this browser in the current session (↓ comes forward, then back to your draft), and Ctrl+R searches it.
- The browser keeps up to 200 entries per person across sessions, with duplicates removed only within your session.
- Signing out clears this history.
- What 0.27 kept moves to its person the first time 0.28 opens signed in as them (a sign-out before that clears it).
- Older unscoped history is discarded.

## Dictation

- The mic beside Send, in the message box and in Lantern's, dictates with the browser's own speech recognition, in the language the browser is set to.
- Words show in the box as they are heard and stay once the browser settles on them: at the caret while the box has the focus, after its text when it does not, with a space where they meet.
- Words typed meanwhile stay too, and a phrase still being heard when you type or move the caret elsewhere finishes where it is, the next one going to the caret.
- It never sends by itself: tap the mic again (or Alt+V, which dictates into Lantern's box while Lantern is open, else into the session's) to stop, read it over, and send.
- Sending, leaving the session, closing Lantern, or switching away from the tab stops it as well.
- What was heard is kept as a draft, like typing.
- While it listens the mic takes the accent, with a ring that breathes (still, with reduced motion), and the box says "Listening…".
- On a phone while HADAL works, the mic takes Send's place until there is something to send.
- It needs a browser with the Web Speech API: Chrome, which sends the audio to Google's servers to recognise it, and Safari, on iOS too.
- Where there is none (Firefox), the mic does not show.
- Browsers give a page the microphone only over https or on localhost, as HADAL is served through the Cloudflare Tunnel, Tailscale Serve, or on this device.
- A blocked microphone, silence, a missing microphone, or no network says so in a notice.

## Long pastes

- Pasting more than 20 lines puts a placeholder such as `[Pasted text #1 · 240 lines]` in the box.
- The message goes out with the text in its place.

## Diagrams and math

- Mermaid fences render as diagrams.
- Inline `$…$`, display `$$…$$`, and `math`, `latex`, or `tex` fences render as LaTeX.
- A closing `$` must have no space before it and no letter or digit after it, so prices and text such as `PATH=$HOME/bin:$PATH` stay plain.
- The owner can turn Diagrams off in Menu → **Extensions**.
- The original text remains in the conversation.

## Share to HADAL

- With HADAL on the home screen (Android), share a link, some text, or a screenshot from any app to HADAL: pick a session or a new one, and it goes into the message box with the files attached, ready to send.

## Uploads

- In normal chat and Lantern, attach files with the picker, paste files or images, or drop them into the message box.
- Files are saved on the server for the conversation you send to and their paths are given to the agent.
- Supported images also go straight to models that accept them.
- That includes HEIC and HEIF photos (from an iPhone, say), which the server converts to JPEG for the model in a worker, one photo at a time, with limits of 30 seconds and 64 million pixels (a photo that big needs about 1 GB of memory while it converts), so a broken or huge photo gets a notice and does not hold up the server.
- The original stays in the session's uploads.
- When the image the model gets differs from the file, its line in the message says so: the format when it changes (`[Image: shown to you as JPEG.]`, always for a HEIC photo), and, in the words of HADAL's `read` tool, the original size, the shown size, and the multiplier when it is made smaller.
- An image that does not change gets no note.
- A sent HEIC photo shows in the chat and in Lantern as the JPEG the model got.
- When the model did not get one (a model without images, or a failed conversion), or when HADAL cannot be sure which image is the photo's (the message names an image with `@`, or another attached image failed), it shows as a file.
- An image starts to be made ready for the model as soon as it uploads, so a send seldom waits for it.
- In a session's message box (not Lantern's), attached files stay across a reload, as the draft does, and leave with your sign-out.
- While a message is on its way, the box dims and holds what it sends, its words, files, and quote, which no key, dictation, or × changes until it went (in Lantern's box too, which empties as it sends), also when it shows again meanwhile (you went to another place and came back), so it cannot go twice.
- Text sent to the box meanwhile (Send to HADAL) goes in once it went or failed, and so does a queued message taken back with Edit, kept meanwhile in the browser, also through a reload or a move.
- The same words and files sent again after a lost answer, also after a reload, find the message that went instead of making a second.
- Once you change them, or after an answer that said it was refused or failed, they go again.
- If the send fails, it is all there to send again, with its quote.

## Code in your messages

- In a message you send, `` `code` `` and a fence of ` ``` ` lines show as code, the way HADAL's replies show it, colored when the fence names a language (` ```js `).
- A span closes with as many backticks as opened it, a fence's lines stand on their own, and a stray or unclosed one stays text.
- Nothing else is formatted: `*`, `#`, lists, and spacing stay as typed, and @mentions outside code stay buttons.
- Only the display changes: HADAL, exports, and ↑ get the message as written.

## Rich replies

- Code blocks in HADAL's replies show their language and a Copy button, with syntax colors for the common languages (no dependencies, so it works offline), and a block of more than 40 lines folds until you ask for the rest.
- Some show more than code, with the code a tab away: an `html` block (or a reply that is a whole page) is previewed as a page, inline, with its scripts off and nothing loaded from anywhere.
- **▶ Run** runs its scripts in the artifacts' sandbox, where it can reach the internet but not the app.
- An `svg` block is drawn as an image (tap it for full screen).
- A `diff` or `patch` block opens in the diff viewer.
- While HADAL is still writing, they show as code.
- Write cards color the file they write, and the file viewer previews `.html` files the same way, with Run.
- **Cards in the reply.** An `artifact` call with `inline: true` (an `artifact_inline` call, in a session from before 0.28.0) shows as a card in the reply, as the `html` block above with the artifact's name and version in its bar, an **Open** button for the artifact viewer at that version, and the same Preview/Code and Run/Stop.
- A failed, denied, or stopped call shows as a step with its reason instead.
- The result records the version its call made, so each card keeps showing its own: an update by HADAL adds a new card, and earlier cards, in this session and a fork, do not change.
- A card's page is read from the artifact's own address, so whoever can see the session sees the card, a viewer and someone invited to this session alone included, and each can Run it.
- Once run, its page gets what an artifact's does: a follow-up for the message box (a notice for a viewer) and saved state under the artifact's id, shared with the viewer.
- A preview grows to fit the page, up to 1200 px, and a running page up to 900 px, then scrolls inside.
- On a phone the bar takes two lines.
- A viewer already open on an older version stays on it and offers "latest is vN" after an update.
- Only a call HADAL makes itself is a card: one made inside a codemode script is one of its nested calls, and in Lantern's panel the call is a line among its steps.

## Images inline

- Attached images show as thumbnails (also in the composer before you send).
- When HADAL writes `![description](path)` with a path on the server (absolute, `~/…`, or relative to the session's folder), the image shows in its reply.
- Images a tool returns and SVG artifacts show inline too.
- An image HADAL reads with `read` (often one you just sent) shows only when its call is opened, so it is not on screen twice.
- Tap any image to see it full screen.
- Only real image files are shown: the server checks a file's bytes, not only its name.
