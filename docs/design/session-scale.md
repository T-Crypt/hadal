# Sessions at scale: the archive without the lag

Design note, 2026-12-12. Phases 1, 2, 3, and 4, and the `session-touched` refinement, are implemented (2026-12-22). This
page says why a large archive makes HADAL slow and how to make it cold, with the checks that
prove each step. It does not change what a session is, what is stored, or what is deleted.

**Status (2026-12-22):** Phase 1 (active-only wire list and paged archive) is implemented. Phase 2 (the activity
document, so messages stop rewriting the session catalogue) and the `session-touched` event are implemented. Phase 3
(lazy startup) is implemented 2026-12-22. Phase 4 (bulk archive and archive search) is implemented 2026-12-22.

## What this fixes

The archive is a flag on a session, so archived sessions stay in the same list, in memory, and in every state
update. At 1,000 archived sessions the list becomes large, each message rewrites it, and the Archived tab draws every
row. The fix has two parts: archived sessions leave the live list and are read a page at a time, and a message stops
rewriting the whole session catalogue.

## What we measured

From the live data folder on 2026-12-12 (`~/.hadal/hadal.sqlite`, read only):

| Measure                   | Value                                                               |
| ------------------------- | ------------------------------------------------------------------- |
| Database size             | 1.6 GB                                                              |
| Conversations             | 1,489                                                               |
| Entries                   | 231,450                                                             |
| Documents                 | 13,978                                                              |
| Sessions in the catalogue | 601                                                                 |
| Archived sessions         | 376                                                                 |
| Active sessions           | 225                                                                 |
| Full list as JSON         | 117,271 bytes                                                       |
| Active list as JSON       | 42,502 bytes                                                        |
| Archived list as JSON     | 74,770 bytes                                                        |
| Average catalogue entry   | 186 bytes                                                           |
| Catalogue revisions       | 37: one base of 116,865 bytes and 36 deltas of 2,215 bytes in total |
| Recent catalogue deltas   | 36; 12 set only `updatedAt` on one busy session                     |

The catalogue is one document (`pocket.sessions`) whose value holds every entry. A recent sample showed the hot
path: most changes set one session's `updatedAt`, but the document value has to be materialized, copied, and sent
again.

Not measured yet: server time in `sessions()`, browser frame time, and startup wall time on this data. Phase 0 adds
those numbers before a change claims an improvement.

## Where the time goes

1. **The live list carries the archive.** Every client gets every session, archived or not. The archived rows are
   75 KB of the current 117 KB and are only shown in one tab.
2. **Every message rewrites the catalogue.** `Commands.#touched` commits `SessionsDoc` to move a session up. The
   delta is small; the value is not. `PocketApp.#documentCommitted` copies all entries and schedules a list send.
3. **The list is rebuilt and compared per client.** `#scheduleSessions` waits 400 ms, then `sessions()` maps and
   sorts every entry and `#sendSessions` compares the full JSON to what the tab last got.
4. **The Archived tab draws every row.** `AllSessions` filters the whole list and draws 40 rows per frame. A
   1,000-row archive is 25 frames and a large DOM, and every list update re-derives it.
5. **Startup reads cold sessions.** `#recover` scans 1,489 conversations and reads up to seven documents each,
   then `Spend.load` reads the usage document for every conversation. Archived sessions pay this cost and have no
   live work.
6. **Nothing is cold.** The server keeps every catalogue entry and the client keeps every row. There is no path
   that loads an archived session only when someone asks for it.

## Goals

- The initial session payload holds active sessions only, plus an archive count. With 1,000 archived sessions it
  stays at or below 50 KB.
- Archived rows load a page at a time, 50 rows, with search on the server.
- A message does not write the full catalogue. Ordering still moves the session up.
- Startup reads archived sessions only when they are busy or opened, and its total time is measured on production
  data.
- No session data is deleted. The archive stays a reversible flag.

## Design

### 1. The live list is active only

Keep `PocketApp.sessions()` as the full catalogue for internal callers: access checks, spend, linked sessions, the
CLI, and extensions that call the host. Add a projection for clients:

- The `sessions` event carries `{ sessions: active, archived: { count, newestAt } }`.
- `hello` and `switchTo` carry the same projection.
- `GET /api/sessions` keeps its current answer for the CLI. Add `?archived=1&before=<cursor>&limit=50&q=<words>` for
  pages.
- The cursor is the last row's `updatedAt` plus its id, so rows with the same time do not repeat or vanish.

The server maps only the page it returns: filter archived, apply the person's access, sort, slice, then build
summaries. It does not build 1,000 rows to return 50.

### 2. The client keeps the archive out of its state

- `store.state.sessions` holds active rows only, as it does now for the active tab.
- New state: `archive = { rows, cursor, loading, total, query }`. It is not saved to IndexedDB until a row is
  opened.
- The Archived tab asks for page 1 when it opens, page 2 when the last row comes into view, and a new page 1 when
  the query changes. It never relies on `state.sessions`.
- An archived session opened by URL still resolves through `sessionById`. The view carries its title and folder,
  and a one-session fetch fills the row when the list does not have it. The active list ignores archived rows.
- `setArchived` still moves one row: unarchive removes it from the archive page and refreshes the active list.
- Extensions that read `store.sessions` see active sessions only. `store.archive` is the documented place for the
  archive. This is a behavior change and needs a line in the extension API notes.

### 3. Activity leaves the catalogue

Add a latest-only conversation document:

```ts
export const SessionActivityDoc = defineDoc<{ at: number }>({
    kind: "pocket.activity",
    version: 1,
    ...rebased,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    initial: () => ({ at: 0 }),
});
```

- `Commands.#touched` writes `SessionActivityDoc` on a message. It writes `SessionsDoc` only when it also sets the
  first title.
- `PocketApp.#movedUp` writes `SessionActivityDoc` when a run starts.
- `Commands.updateSession` writes the title and the activity in one commit.
- `sessions()` uses `max(meta.updatedAt, activity.at)`.
- `#recover` loads activity for catalogued sessions and keeps it in memory. A missing document falls back to
  `meta.updatedAt`, so an older data folder keeps its order.
- `#documentCommitted` updates the map and schedules the list. If measurements show the full active list still
  sends too often, add a `session-touched` event with `{ id, at }` and let the client reorder one row. Do that only
  with a number that says it is needed.

An older HADAL that does not know the activity document still lists sessions by the title and creation order. It
loses recent ordering, not data.

### 4. Startup reads the cold archive lazily

- Read `SessionsDoc`, then split active and archived.
- Always read `LiveDoc` for every conversation: a busy archive session still needs its run.
- Read the heavy documents (`Agent`, `Chat`, `Authors`, `Subagents`, `Background`, and the failure record) only for
  active sessions or busy archived sessions. An idle archived session is loaded when its room opens.
- For spend, use `SpendDoc.counted` for cold sessions and read `UsageDoc` for active or busy sessions. Run one
  bounded reconciliation after startup for any usage the stored spend has not counted, and log what it found.
- The session list still shows the archive count without reading archived rooms.

### 5. Archive operations

- Bulk archive is one server route and batches of 50 commits. The dialog shows how many sessions match before it
  runs, and the result is reversible with unarchive.
- Search covers title, folder, and model on the server. Extension words such as tags are client-only and search the
  pages already loaded.
- No empty-archive button and no automatic deletion. A permanent delete, if it is ever added, needs an export, a
  typed confirmation, and a separate design note.

## Phases

| Phase | Change                                              | Ship when                                                                                                                             |
| ----- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Timing and payload counters, baseline on real data  | The numbers in this page are filled in                                                                                                |
| 1     | Active-only wire list and paged archive             | Implemented 2026-12-22: 1,000 archived sessions add no rows to the initial list                                                       |
| 2     | Activity document; messages stop rewriting the list | A message writes no `SessionsDoc` delta and ordering still moves                                                                      |
| 3     | Lazy startup for archived sessions                  | Implemented 2026-12-22: startup reads heavy documents only for active or busy archived sessions, and idle archived rooms load on open |
| 4     | Bulk archive and archive search                     | Implemented 2026-12-22: 500 sessions archive in batches of 50 commits, a dry run counts matches, and tabs update once per batch       |

### Phase 0: measure

- Server: behind `HADAL_PERF=1`, log `sessions()` count and time, the JSON byte size per send, and the number of
  sends per minute per client. Log `#recover` total and the count of document reads. Log `Spend.load` reads and
  time.
- Client: mark the `sessions` handler and the `AllSessions` memo with `performance.mark`, and report long tasks
  over 50 ms in a development build.
- Benchmark: a script builds synthetic catalogues of 600, 1,200, and 2,400 rows and reports map, sort, and
  stringify time. It is a lower bound for `sessions()`, not a replacement for the app.
- Run three sessions at once and record the list sends and payload bytes for five minutes.
- Record the startup time on a copy of the production data folder, never on the live folder.

### Phase 1: active-only wire list

Files: `src/server/app.ts` (`sessions`, `#scheduleSessions`, `#sendSessions`, `#helloFor`), `src/server/http/api.ts`
(the archive page), `web/store.js` (the list handler and state), `web/sessions.js` (`AllSessions`, the Archived
tab), `web/actions.js` (page fetch), and the extension API notes.

Implemented (2026-12-22):

- `PocketApp.sessions()` remains the full catalogue. `PocketApp.sessionList(user?)` returns the browser projection
  `{ sessions: activeRows, archived: { count, newestAt } }`, where `newestAt` is the newest effective `updatedAt`
  (the newer of catalogue `updatedAt` and activity) among the archived sessions the person can see, or `null`. Rows
  sort by `updatedAt` descending, then `id` ascending.
- The `sessions` event carries that projection. `hello` includes the same `sessions` and `archived` fields. `switchTo`
  sends the same `sessions` event with the projection when the connection's last list differs; it keeps its `sessions`
  JSON dedupe per client.
- `GET /api/sessions` without `archived=1` keeps its full-catalogue array for the CLI. `GET
/api/sessions?archived=1&before=<cursor>&limit=50&q=<words>` returns `{ sessions, next, total, newestAt }`:
  `sessions` is the page (50 by default, at most 100), `next` is the opaque cursor (`base64url([updatedAt, id])`) or
  `null`, `total` is the matched visible archived count, and `newestAt` is the newest matched effective `updatedAt` or
  `null`. `q` matches title, folder, and model on the server; invalid cursors or limits answer 400.
- `GET /api/sessions/:id` returns one visible row (the same shape as a list row), so a tab opening an archived session
  by URL can fill its row when the live list does not carry it.
- The browser store keeps `state.sessions` active-only and `state.archive = { rows, cursor, loading, total, query }` for
  archive pages. `loadArchivePage` resets or appends pages; `sessionById` resolves both loaded lists and a fetched row.
  The Archived tab fetches page 1 on open or query change and page 2 when its sentinel comes into view. Archive pages
  are not written to IndexedDB; only an opened session's view is saved, as before.

Tests:

- 1,000 archived and 10 active: the `sessions` event has 10 rows and an archive count of 1,000.
- The first archive page returns 50 rows and a cursor; the second page starts after it; no row repeats.
- A scoped person sees only their sessions in both lists.
- Unarchive moves the row out of the page and into the active list.
- Opening an archived session by URL resolves its title and folder.
- The client never writes archive pages to IndexedDB unless a row is opened.

### Phase 2: activity document

Files: `src/server/docs.ts`, `src/server/commands.ts` (`#touched`, `updateSession`), `src/server/app.ts`
(`#movedUp`, `#documentCommitted`, `#recover`, `sessions`).

Tests:

- A message commits `pocket.activity` and no `pocket.sessions` delta.
- The list order follows the activity time, and a missing activity document falls back to `updatedAt`.
- A rename writes the title and moves the row up in one commit.
- A restart keeps the order.
- A fork starts with no inherited activity.

### Phase 3: lazy startup

Files: `src/server/app.ts` (`#recover`), `src/server/spend.ts` (`load`).

Implemented (2026-12-22):

- `#recover` reads `SessionsDoc` and the conversation creator edges, splits active and archived, and reads `LiveDoc`
  for every conversation. It reads the heavy documents (`Agent`, `Chat`, `Authors`, `Subagents`, `Background`, and
  `RunFailureDoc`, with attribution recovery and the failure line) only for active sessions or archived sessions with
  a live run or compaction. An idle archived session's heavy documents load once when its room opens (`roomOpened`,
  `ensureLoaded`), or when a request, scheduled message, background task, or extension first uses it.
- Catalogue-only state (activity, archive count, paged archive, folder-lock sealing checks) needs no cold room. Opening
  the same session again reuses the loaded state and room.
- `Spend.load` reads `UsageDoc` for active or busy conversations and uses `SpendDoc.counted` for cold ones. After
  startup it checks at most `RECONCILE_LIMIT` (32) cold conversations, most recently active sessions first, for
  uncounted usage, attributes any difference as startup did before, and logs what it found. A data folder with no
  `SpendDoc` still reads every usage document once to seed it.

Tests (`test/session-lazy.test.ts`):

- With 1,000 archived and 10 active, startup reads the heavy documents for 10 rooms and `LiveDoc` for all 1,010
  conversations, and `UsageDoc` reads stay bounded.
- A busy archived session still gets its agent, chat, and failure state.
- Spend totals match the old path on the same data, including uncounted usage reconciliation and its log line.
- Opening an all-archived-idle session loads its room docs on demand, and a second open does not read them again.
- Edge cases: an empty archive, a failed room load that retries cleanly, a catalogue entry with no conversation, and
  scoped access hiding an archived session's documents.

### Phase 4: bulk archive

Files: `src/server/commands.ts` (a bulk archive command), `src/server/http/api.ts`, `web/sessions.js` (the
dialog and progress), `docs/` for the behavior.

Implemented (2026-12-22):

- `POST /api/sessions/archive` runs `Commands.archiveSessions(user, request)`. The request takes optional
  `{ dryRun, olderThanDays, folder, model, q }`: active sessions the person can see, effective `updatedAt` older than
  the days (when set), folder path contains, model id contains, and words in title, folder, or model (the same server
  search as the archive page). `dryRun: true` returns the counts and changes nothing.
- Real runs commit at most 50 sessions in each commit, setting only the archived flag. After every finished batch,
  `PocketApp.flushSessionList()` sends the active-only projection and archive count once, cancelling the usual 400 ms
  debounce; 500 sessions send 10 `sessions` events, not 500. The result lists `archivedIds` and `remainingIds` (plus
  `archived`, `batches`, `remaining`, `matched`, `eligible`, `skipped`, and `error` when a batch fails). A failed batch
  stops the run: earlier batches stay archived and nothing is rolled back or deleted.
- It skips busy sessions and sessions with repeating schedules, counting them in `skipped.busy` and
  `skipped.repeating`; Lantern's conversation is not in the session list, already archived sessions are not matched,
  and folder-lock seals, `updatedAt`, transcripts, and all other documents stay as they were. A scoped person matches
  only sessions they can see; viewers are refused (`requireSteer`). One-time schedules do not skip a session.
- The session list's head has a bulk archive button that opens a sheet (`BulkArchiveSheet` in `web/sessions.js`,
  sheet type `bulk-archive`): idle days (default 30), folder, model, and words fields; a debounced dry run shows how many
  active sessions match and how many are skipped before **Archive N sessions** is enabled; while running it shows
  progress from the per-batch session list updates; the result reports archived/remaining counts and batches, offers
  no rollback, and says sessions come back from the Archived tab. Existing unarchive (`setArchived` and the row/selection
  action) works on archived rows; the dialog refreshes archive page 1 after a run.
- No cold archived room is loaded: matching reads the active projection and schedule snapshots only.

Tests (`test/bulk-archive.test.ts`, `test/bulk-archive-ui.test.ts`):

- A dry run counts matches by idle days, folder, model, and words and changes nothing.
- 500 sessions archive in 10 commits of 50; a failure at the third commit leaves 100 archived, reports 400 remaining,
  and reports the error.
- The active list and archive count update once per batch (10 `sessions` events, no `session-touched`), not once per
  session.
- Access checks (scoped visible sessions only, viewer 403), archive safeguards (busy, repeating schedule, recent,
  already archived, Lantern, sealed sessions), empty matches, no sessions or messages deleted, and reversible unarchive.
- The browser test drives the dialog's dry-run count, confirm, result, active list/archive count update, and unarchive
  when a Chromium-based browser is available.

## Data safety

- The archive flag and every transcript stay where they are. No phase deletes a session or a message.
- `SessionsDoc` keeps its kind, scope, history, and fork settings. The plan adds a document; it does not rename or
  move one.
- Activity is additive and optional. An older server reads the catalogue as before.
- The archive page uses the same access checks as the list. A person invited to one session cannot page the rest.

## Open questions

- Should an archived session that starts a scheduled run appear in the active list? Today it stays archived, and
  the person gets a notice. Phase 1 keeps today's behavior; decide before the wire change if that is wrong.
- Is `updatedAt` the right order for the archive, or should the archive sort by when it was archived? Sorting by
  `updatedAt` needs no new stored field.
- Do extensions need a host call that pages the archive, or is `GET /api/sessions?archived=1` enough?
- What is the startup target? Set it after Phase 0 measures the current time on the production copy.
