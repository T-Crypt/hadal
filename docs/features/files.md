# HADAL features: Files, browser, and artifacts

The file viewer, Changes, the built-in browser, artifacts, and Design.

## Files at a tap

- Inline code paths in HADAL's replies (`src/app.ts`, `app.ts:42`), Markdown links to local paths (such as `[config](/etc/app/web.env)`), file mentions in messages, read/write/edit cards, and Changes open a viewer: text with line numbers and syntax colors (Markdown rendered too), images, and folders to browse, with **@ Mention** to put the file in the message box.
- While the Files tile is open, they open there instead of in a sheet.
- Opening a file that is already shown reads it again, so after an edit the viewer shows the new text.
- The old text stays on screen until the new text arrives.
- Someone invited to one session sees its folder only, and only the owner opens HADAL's own folder and HADAL's data.
- For the owner, Ctrl+click (⌘+click on a Mac) on such a path, or on a row in the Files tile, shows it in the file manager of the machine HADAL runs on (Files, Dolphin, Finder, Explorer), selected in its folder.
- Does the folder button in the viewer, with a mouse.
- It opens on that machine, not on the device you click from.

## Files tile

- Menu → **Files** (or Alt+E, `/files`, or the launcher; the folder button in the top bar, where the pane has room) shows the session's folder beside the conversation on wide screens, where the Browser and People panels dock (one of the three at a time), and full screen on phones.
- Each session remembers which panel it showed (Files and its tab, Browser, People, or an extension's, such as Design): going back to it, reloading, or opening it in another tab of the same device shows that panel again.
- Lantern's floating panel stays as it is across sessions, and Lantern as a board opens with no panel beside it.
- Its bar has a switch between **Files** and **Changes** (with the count of changes), the folder's path, and close.
- **Files** is a tree of the folder that opens as you go (changed files carry an M, A, or D, folders holding changes a dot, and arrow keys move through it), a **Go to file** box that matches across the whole folder as the `@` menu does, and the file you pick, beside the tree when the tile is wide enough (600px) and in its place when not.
- **Changes** is the review below.
- Drag the tile's edge to resize it.
- Esc closes a file open over the tree, and then the tile where it covers the conversation, as back does.

## Changes

- The Files tile's **Changes** tab (or the count of lines added and removed in the top bar, `/changes`, or Menu → **Changes**): every uncommitted change in the session's folder as one review, file by file.
- Summary counts include new text files before and after staging (an untracked one over 2 MB shows no count).
- Binary files have no line counts.
- Each file has a header that stays in view while you scroll its lines, with a fold chevron, what kind of change it is (M, A, D, or R in a small tile), its counts, and a **Viewed** checkbox button that folds the file.
- Viewed files stay folded on this device until their diff changes again, and the summary says how many you have seen.
- Diffs show side by side when there is room and unified when not (Auto, Unified, or Split, as you pick, with long lines wrapped or not), with line numbers on both sides, syntax colors, and the words that changed within a line marked.
- A changed line is paired with its new version by likeness, not only position.
- The unchanged lines between changes are a tap away, a few at a time or all at once, read from the file as it is now (and only when it still matches the diff).
- Tap a line number to open the file there.
- A tree of the changed files (beside the diffs when wide, behind **Files** when narrow) jumps to one, a filter narrows them, and **Agent only** keeps the files the agent edited.
- Diffs load as they near the screen, a few at a time, and the review looks again a moment after HADAL moves on.
- Keys: `j`/`k` the next or previous file, `n`/`p` the next or previous change, `v` viewed, `s` the layout, `w` wrapping.
- From a file's header, **↺** (tapped twice) puts it back as the last commit has it, or deletes it if it is new.
- HADAL is told, and it waits while HADAL works.
- A file with a merge conflict, or a rename, is left to git.
- Outside a repository it lists HADAL's edits alone.
- Someone invited to one session sees the changes in its folder only.

## Built-in browser

- Menu → **Browser** (or Alt+B, `/browser localhost:5173`, or the globe in the top bar while a page is open; on a phone, a dot on the places button by the message box says so) opens a real Chromium page that runs on the server: beside the conversation on wide screens, full screen on phones.
- Type an address (`localhost:5173`, `example.com`), or (the owner) tap a row under **Running on this machine** on the start screen.
- A green dot in the rounded address field marks an open page.
- Tap, drag to scroll, and type into the page (the keyboard button sends text from a phone).
- The size button switches between fitting the panel (the page follows the panel when it changes size), desktop, phone, and tablet sizes, and the console button shows the page's logs and errors, with a warning-colored error count.
- HADAL's `browser` tool uses the same page: it opens addresses (dev servers, HTML files on the machine, any site), reads a snapshot of the page's text and controls, clicks, types, takes screenshots it can see, reads the console, and runs JavaScript in the page, while everyone in the session watches.
- Each session has one page, in a browser context of its own.
- Links that open a new tab open there instead, and dialogs are accepted.
- Anyone in the session can watch.
- Using the page takes steering rights (and the wheel, while take turns is on), the addresses people open show in the chat, and only the owner opens files from the address bar.
- The browser reaches what the server reaches, `localhost` and its network included, and Lancet Guard does not check it (see SECURITY.md).
- A restart closes the pages, and each opens again at its last address and size.
- Where the panel covers the conversation, Esc closes it, unless the page has the keys (then Alt+B does).
- In plan mode HADAL may look at pages but not click, type, or run scripts in them.
- It needs Chromium, Chrome, Brave, or Edge on the server (or `HADAL_BROWSER`).
- The owner can turn it off in Extensions, which closes the panel too.

## Artifacts

- The `artifact` tool publishes versioned HTML pages, Markdown documents (shown in the app's theme), or SVG images.
- Give it `content`, `edits` against the latest version, or a `path` to a UTF-8 text file on the server (up to 2 MB).
- A path can be absolute, start with `~/`, or be relative to the session's folder.
- The file is copied into a durable version, not linked: changing or deleting the source does not change the artifact.
- For a new artifact, `.html`, `.md`/`.markdown`, and `.svg` infer its type.
- A path update keeps the existing id's type.
- A page can carry a bundle of files (since 0.26.0).
- `assets` adds up to 200 entries, each `{ name, path }` (a file on the server, binary allowed, copied and not linked) or `{ name, content }` (UTF-8 text): images, fonts, stylesheets, scripts, data files, or more HTML pages.
- A name is a relative path of letters, digits, dots, underscores, and hyphens, up to 200 characters, with no `.` or `..` segment.
- A new version keeps the assets of the one before it.
- An entry with the same name replaces one, and `removeAssets` drops some.
- One asset is up to 5 MB, and one version's assets up to 20 MB.
- A relative URL in the page (`assets/logo.png`, `about.html`) loads from the bundle in the viewer, in an inline card after Run, in the artifact's own tab, and in a published link.
- Each file is sent with the sandbox's policy, `nosniff`, and a type from its extension (an unknown one is never HTML).
- Assets are stored once for each content hash.
- A private page reaches its assets through a signed address that lasts 12 hours, so a page left open longer loads new assets only after a reload.
- `group` (a lowercase slug) puts artifacts together as variations of one design, and `kind` (`page` or `deck`) says what a design is.
- Design uses both.
- Artifacts from before 0.26.0 work as they did.
- `inline: true` (since 0.28.0, one tool; before it a second tool, `artifact_inline`, sent almost the same schema again on every request) is the same store for HTML only (`content` or `edits`, no path, no `type` but `html`): the call shows as a card in the reply, between HADAL's words, instead of a link (see Rich replies).
- HADAL's guide says when to use which: the card for a small interactive piece that belongs to what it is explaining, the viewer for a whole page, a game, a Markdown document, or an SVG image.
- An id made by either tool takes versions from both, but an `inline: true` call refuses an id that is Markdown or SVG, and the `artifact` tool cannot change the type of an id that has had an inline version (a card names a version, and the page comes by the artifact's type): HADAL uses a new id for that.
- HADAL's guide mentions `inline` only in sessions whose `artifact` tool has it (Lantern's has not), and says that only a direct call shows a card.
- Sessions from before 0.28.0 keep their `artifact_inline` calls and results as stored, and still show them as cards, also in forks.
- The model is shown those calls as `artifact` with `inline: true` in its requests, so it does not repeat a tool it is no longer offered.
- The Artifacts sheet lists every version in a rounded card grid.
- Opening one shows the sandboxed viewer (or its own tab).
- The list does not run artifacts as previews.
- Artifacts cannot reach the app or its cookies.
- In the viewer, an HTML artifact can ask for two things, which HADAL knows how to build: a **follow-up**, a message it puts in your message box (after your draft, starting with which artifact it is from, with any selection as JSON) for you to read and send, never sent by itself, and only after you tap the page (a real tap or key press in the page, up to 5 seconds before: the page cannot fake one, and `window.focus()` does not count; each tap serves one follow-up), at most every 2 seconds (the viewer then closes, so the box shows).
- **saved state**, up to 16 KB of JSON that it saves for you alone, so its filters and inputs come back after a reload, a restart, or on another device.
- Saved state stays out of HADAL's context, belongs to the artifact rather than a version, and starts empty in a fork.
- A page that changes the state's shape names a new schema, and the old state then reads as none.
- Only people who can write to HADAL get a follow-up.
- A viewer gets a notice.
- HTML run from a reply (▶ Run) can offer a follow-up too, but keeps no state.
- Only the artifact's first page is heard: as it starts, it opens a private channel to the app (a script the server puts first in an HTML artifact's page when a frame asks for it, and in the frame page that runs a reply's HTML), and everything goes over that channel, so a page the frame goes on to cannot use it and an answer still on its way never reaches it.
- `schema` is a string (a number is refused, for a get and a set alike).
- The bridge is for HTML artifacts, not Markdown or SVG.
- Neither works in a published link or an artifact's own tab.
- A session keeps up to 300 saved values.
- A person removed from the app keeps theirs until the session goes.
- **Share** in the viewer publishes one artifact to anyone with the link (`/pub/<token>`), with no sign-in: the page is the artifact's own sandboxed one, so it still cannot reach the app, and its address is the whole of the access.
- A bundle's files are at `/pub/<token>/<name>`, checked on every request: ending or expiring the link closes every file, a link that follows the newest version follows its assets, and a pinned link keeps its own.
- A published page gets no bridge.
- A share either stays at the version it was made from or follows the artifact's newest, and either lasts until it is ended or closes after a day, a week, or a month.
- **End** closes it at once, and the address then answers nothing.
- Only people who steer and see every session publish or end one, or see its address, never viewers or someone invited to a single session.
- The sheet lists the session's links still in force, with the address to copy.
- It starts at the server's public address when a tunnel gives one, else at this browser's.

## All artifacts

- The rail's artifact button opens every artifact in every session you can see, grouped by session (archived sessions are left out), newest first.
- Each row shows its type, size, age, and the number of its current (latest) version, as `v3 / 3` of the versions it has (`v1` when it has one).
- A tap opens that version in its session.
- The launcher's **All artifacts** opens it too, which is the way on a phone.
- The list is `GET /api/artifacts`.

## Design

- On by default (Menu → **Extensions** turns it off).
- A canvas beside the chat for HADAL's HTML designs: prototypes, screens, one-pagers, and slide decks.
- A design is an artifact, so versions, the sandbox, saved state, and share links work as they do for any artifact.
- Open it from the rail, the places, **Open in Design** in the artifact viewer, or `/design-open` (with an artifact's id to open that one).
- On a wide screen the panel sits beside the chat.
- On a phone it covers the chat, and the way back keeps the canvas as it was. Since 0.26.0.
-   - **The canvas.** A picker of the session's HTML artifacts (newest first, variations together).
- The page in the artifact sandbox, at phone (390×844), tablet (820×1180), desktop (1280×800), or a custom size.
- Fit or zoom, and a light, dark, or theme backdrop.
- A new design that HADAL makes opens by itself, unless you are in a mode, have a draft, or it is a variation of the open design.
-   - **Versions.** A timeline of every version, side-by-side compare of two, and **Go back to this one**: it makes a new version that is a copy of the old one, assets included, and does not ask HADAL.
- A repeated tap finds the version it made.
-   - **Comment.** Tap an element and write a note: it becomes a numbered pin.
- Comments are shared with everyone who sees the session, last across restarts, and belong to the version they were made on.
- **Send N to HADAL** puts one message with all open comments (each with its element as JSON) in the message box for you to send.
- Only the author or the owner changes or deletes a comment.
-   - **Edit text.** Click text in the page and change it.
- The changes gather in a list, and **Apply N with HADAL** puts one message in the message box.
-   - **Tweaks.** A page can declare knobs (colors, sizes, choices, switches) and the Tweaks tab shows them as controls that change the page live.
- Values are each person's own, kept for each design.
- **Keep these** puts them in the message box so that HADAL writes them into the design.
-   - **Variations.** Artifacts of one group show as a grid of live thumbnails.
- **Use this one** puts a message about it in the message box.
-   - **Export and share.** PNG, PDF, PPTX (decks), and an HTML zip, from the menu.
- The file is written in the session's `exports/` folder and the browser downloads it.
- **Share a link** is the artifact viewer's Share.
- There is no Canva export.
-   - **What HADAL does.** Its guide, `src/server/guides/design.md`, which HADAL reads before it makes or changes a design (a short prompt section, only while the module is on, points to it), gives HADAL an order of work, after Claude Design's (since 0.27.0): one round of questions when the work is new or unclear, then a start from what exists (the design system, the code, the screens) rather than a mock from scratch, a first version early, iterations, a check, and a short reply.
- A screen that exists is redesigned from itself: HADAL reads its code and data first, makes version 1 the screen as it is today (in its place in the app, compared with a screenshot of the real one when it can get one), and then changes it in new versions, within what the code supports.
- A change that needs new data or server work is marked in the design and named in the reply, and a different direction becomes a new artifact in the same group.
- The product's own type sizes, spacing, and density win over the guide's craft defaults.
- It also gives HADAL a page skeleton and craft rules: one HTML artifact for each design, `data-pid` on meaningful elements, a tweaks manifest of 3 to 8 knobs bound to the system's tokens, assets for images and fonts, variations as a group of 2 to 4 artifacts, a link to `ds/tokens.css` when the project has a design system, and a check with `design_preview` before it replies.
- When the project has a system, the prompt section carries a summary of it (roles and components first) as untrusted project data.
- Its tools: `design_preview` renders a version in a private headless Chromium (never the browser people watch) at mobile and desktop sizes, or the sizes asked for, and returns screenshots and a short report (see **Checks**).
- Its options are `checks` (on by default), `tweaks`, `colorScheme`, `page` (another page of the bundle), and `actions` (hover, click, or focus on a selector before the screenshot).
- `design_export` writes PNG, PDF, PPTX, or an HTML zip, by default as `exports/<id>-v<version>.<ext>`, and refuses a path outside the session's folder.
- It also takes `tweaks`, a custom `viewport`, and, for a deck's PNG, `slide` (a number, or `"all"` for a zip of every slide).
- A page's PDF is as wide as its viewport, and PPTX slide images have twice the pixels.
- `design_system` reads, scans, and changes the project's design system (see **The design system**).
- The private renderer serves the bundle on a loopback address under a random path and gives Chromium no sign-in.
- Other requests go through `host.fetchPublic`, so a design reaches only public addresses.
- Renders run 2 at once, and more wait their turn.
- Each has 90 seconds.
-   - **The design system.** A project's design system lives in `.pi/design/` in the session's folder: `tokens.json` (W3C Design Tokens, DTCG: groups, `$value`, `$type`, references such as `{color.blue.500}`, tiers for primitives, semantic roles, and component tokens), `tokens.<mode>.json` for each other mode (dark, high contrast, a brand), `components/<slug>.html` (a component specimen with its states), and `guidelines.md`.
- HADAL checks it (broken or circular references, raw values in semantic roles, declared contrast pairs in every mode) and builds `dist/`: `tokens.css` (`:root`, a `[data-theme]` block for each mode, and a `prefers-color-scheme` block), `tailwind.css` (a Tailwind v4 `@theme`, with utilities such as `bg-surface` and `text-primary`), `tokens.<mode>.resolved.json` (DTCG, one for each mode), `tokens.studio.json` (Tokens Studio), `tokens.resolved.json` (a compact summary), and `components.css`.
- A design that links `ds/tokens.css`, `ds/tailwind.css`, or `ds/components.css` gets the current files as assets when HADAL publishes it, a snapshot kept with that version.
- HADAL's `design_system` tool has the actions `scan`, `init`, `resync`, `set`, `validate`, `compile`, `component`, `guidelines`, and the 0.26 `read` and `write`.
- `scan` builds a structured draft from the project's style files: colors in every CSS syntax, roles, the type, spacing, and radius scales, shadows, breakpoints, and dark mode.
- It reads CSS custom properties and rules in CSS, SCSS, Less, and page style blocks; Sass and Less variables with literal values; Tailwind's `@theme` and a `tailwind.config` theme read as a literal; DTCG, Style Dictionary, and Tokens Studio JSON; and Figma `.fig` files, whose variable collections, modes, aliases, and text, effect, and paint styles it reads offline with no account and no network.
- It does not import the file's layers, components, or images, and the report says so. A browser renders the project's pages to fill in what the files leave out.
- `init` starts from a scan or given tokens; it refuses to replace a system unless asked.
- `resync` brings a saved system up to date with code that changed: it adds tokens the code now defines and the system lacks, keeps every token people wrote or changed, and lists values that differ and tokens no longer in the code. It marks tokens as not seen in this scan when the scan read only part of the project. Without `apply` it only reports.
- A resync records where its tokens came from in `$extensions["com.hadal"].source` on `tokens.json`, so a system carries its own provenance.
- A project with only `.pi/design-system.md` (the 0.26 format) keeps working.
-   - **The System view.** The first row of the design picker (or `/design-open system`, or the launcher's "Open the design system") shows the system: **Colors** (role cards with contrast badges first, a live sample card, and the palette as ramp strips in a folded group), **Type**, **Spacing**, **Radii**, **Shadows** (each with its value), **Motion** (durations and easings that play), **Components** (every state, in a frame that runs nothing and loads nothing), and **Guidelines**.
- A section's count is its role tokens.
- The palette and component tokens show their own counts inside it.
- Modes show one at a time or side by side, and a mode's value says whether it is its own or inherited from the default.
- People who steer change a color, a size, a time, a weight, a font, an easing, or a shadow's layers in place, or link a token to another.
- The open design shows each change live when it uses the system's variables.
- The editor lists every contrast pair of a color (an exempt pair shows as exempt, not as a failure).
- **Undo** and **Redo** step through the changes, **Discard** gives them up, and **Save** writes the files and the generated CSS with no run of HADAL (it refuses a change that the checks refuse, or one made on a system that changed meanwhile).
- The menu publishes the documentation page as a design, exports the generated files as a zip, and adds or removes a mode.
- People who only view see everything and change nothing.
- **Focus mode** hides the conversation for wide work.
- On a phone, the canvas fits the screen's width, and until a size is chosen it takes the size of its panel.
- The Design module loads only a small shell at app start.
- The workspace and the System view load when first opened.
-   - **Checks.** A design's **Check** tab and `design_preview` render the page on the server and judge only what the author's CSS sets, never the browser's defaults.
- They report values that are not the system's (colors, fonts, and sizes, each with the exact CSS edit and the nearest token of the matching role).
- They check contrast (WCAG 2.2 AA, judged only where the background is certain), non-text contrast of focus rings and icon buttons (3:1), and tap targets (an error under 24 px, a warning under 44 px).
- They check sideways overflow, image alt text, heading order, a missing `lang`, form controls with no label (a placeholder is not a label), links, buttons, and widgets with no accessible name, no `main` landmark, fonts that did not load, a missing viewport tag, missing `data-pid`s, elements with no visible focus style, long motion with no `prefers-reduced-motion` rule, and author-set input text under 16 px on a phone.
- A check runs in any mode of the system.
- The tab follows the mode and size on the canvas, puts a pin on each element, and **Send to HADAL** puts one message with every finding in the message box.
- **Fix N exact matches** rewrites literals that equal a token exactly to `var(--token)` and saves a new version with no run of HADAL.
- On a phone, the tab starts as a bar with the counts, so the page keeps most of the screen.
-   - **The documentation page.** The System view's menu (and `design_system`) makes a documentation page of the system as a design: navigation, a filter of names and values, and links to every section.
- Color roles with their values, contrast, and copy buttons for the CSS variable and the Tailwind class.
- The contrast pairs in every mode (exempt pairs labelled).
- Palettes, type specimens, spacing, radii, shadows, and motion demos.
- Component state grids with their code; Guidelines.
- Every token with a column for each mode.
- A list of the generated files with how to use them.
- Component states are drawn in shadow roots after an allowlist sanitizer, under a nonce-only script policy, so they paint in screenshots and PDFs and run nothing.
- It runs in the artifact sandbox with no network, so it can be shared with a link or exported like any design.
-   - **Decks.** A deck is a page with `<meta name="pocket-kind" content="deck">` and its slides as `<section class="slide">`, written at 1920×1080 (`<meta name="pocket-slide-size" content="1280x720">` changes that).
- The canvas shows one slide at a time, scaled to fit, with a slide strip, a full-screen present mode, arrow keys, and swipes, and the page needs no navigation script of its own.
- PNG, PDF, and PPTX exports use the same slide size.
- PPTX slides are images with the slide's text as speaker notes, not editable shapes.
- A deck opened in its own tab or published shows one slide at a time too, and printing it gives one page for each slide.
-   - **For page authors.** `data-pid` names an element for comments and pins.
- The tweaks manifest is `<script type="application/json" id="pocket-tweaks">[…]</script>`, an array of up to 40 knobs `{ name, label?, type: "range" | "color" | "select" | "toggle" | "text", value, min?, max?, step?, unit?, options? }`.
- A name that starts with `--` sets that CSS custom property on `:root`.
- Any other name reaches the page as a `pocket:tweak` event on `window`.
- The app speaks to the page through the bridge's `pocket-inspect`, `pocket-edit-text`, `pocket-tweak-set`, `pocket-highlight`, and `pocket-goto` messages, and the page answers with `pocket-picked`, `pocket-text-edited`, `pocket-tweaks`, and `pocket-deck`.
- Only the app's inspector can send those answers, and the app checks their shape and length before it uses them.
-   - **Who.** People who see every session load the module.
- People who steer comment, edit, tweak, go back, and export.
- Viewers read the canvas, versions, and comments.
- Someone invited to one session never loads it.
- While **Take turns** is on, only the driver writes.
-   - **Limits.** The static Preview of an inline card does not load a bundle's assets until you tap Run.
- The inspector adds about 36 KB to each HTML artifact page.
- A second HTML page inside the frame has no bridge, and neither has a page that navigates itself, so comments, edits, and tweaks go quiet there.
- Shadow DOM and nested iframes cannot be picked.
- A comment shows only on the version it was made on.
- On a phone, a 1280 px page at "fit" is small: use zoom or a custom size.
