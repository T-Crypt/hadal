# HADAL roadmap

High level plan, 2026-12-12. This page says where HADAL goes and why. Each item names the metric that decides whether
it stays; a feature that does not move its metric is removed. Per-change plans live beside it in `docs/design/`.

## Where HADAL is now

A durable, multiplayer server that runs agent sessions on local or cloud models, a browser client, and a terminal
client (`hadal cli`) that speaks the same protocol. The prompt is byte-stable within a session, context is pruned
before it is summarised, requests queue per model, and a run keeps the engine holding its cache. Version 0.29.0
ships a reviewed extension gallery, but its index was empty until now.

HADAL is larger than it needs to be. The server starts in about 136 ms on a copy of real data and holds about 298 MB
with one open session, measured 2026-10-11; that is a good base but not a budget. Most built-in modules are on by
default, and their tools and prompt sections load before a session shows whether it needs them. The CLI covers the
loop but not every approval and switch a browser does. No side-by-side task comparison exists against OpenCode 2.

Distribution is part of the same problem. The npm package is `@tcrypt/hadal`; `v0.30.0` is its first release on npm,
and the last tag is v0.30.0 from 2026-12-12. Pi packages are on 1.10.0; Pi Durable migrations run one way, so HADAL
backs up `hadal.sqlite` to `<data folder>/backups/` before a schema migration and `scripts/backup-db` does it by hand.
A user meets these before any feature.

## Principles

1. **The server owns the state.** Sessions, runs, usage, and approvals live in the database. Clients are tabs;
   closing one loses nothing. Every feature works from both clients, or names why it cannot.
2. **Small by default.** A module, tool schema, or prompt section that no session used in a week moves behind tool
   search, or out. The smallest useful context wins.
3. **Measure on the same task.** Compare before and after on the same task, model, and engine, reading
   `/api/metrics/activity`. Compare against another harness on the same task set. A paper's numbers are a lead, not
   a result.
4. **Closer to the model means fewer surprises.** A stable prefix, a stable tool list, and pruning before
   summarising beat a clever prompt rebuilt every turn.
5. **The person decides what runs.** HADAL may observe habits and propose a change. It turns on code, widens a
   permission, or changes a prompt only with an explicit yes.
6. **Reversible by default.** Every schema addition is optional and defaulted; every feature has an off switch;
   every data change has a documented undo.
7. **No AI attribution.** Commits, pull requests, and docs carry the author's name only.

## Interface status (2026-12-23)

The U2 shell is in place beside the Bell look: the floating Dock, pinned or floating Navigator, opaque Stage with the
context strip, floating Command surface, collapsible resizable Inspector (Alt+I), Atlas landing view, Capabilities and
Activity hubs reusing the sheet bodies inline, and Lantern in `--h-signal-2` with `/lantern` as an alias for `/pip`.
The phone flow under 700px keeps its drawer, places sheet, and swipes, with Capabilities and Activity added to places.
Appearance now calls the `tiling` setting **Surfaces: Floating / Flush**. Remaining interface work is U3/U4 component
restyling (transcript, tool cards, sheets, files, browser, people, gallery) and U5 atmosphere/motion polish; the stage
View Transition styles wait on wrapping each stage switch in `document.startViewTransition`.

## Track 1: slim, fast, and at parity with OpenCode 2

Goal: the same work, in fewer tokens and less time, on a server small enough for the box that serves the model. The
external baseline is OpenCode 2.5.1 on the same model, engine, and task set.

What OpenCode 2 changed, from its docs and releases (read 2026-12-12; not measured here yet):

- One background service serves every client through a revised server API and SDK, instead of a server embedded in
  the terminal.
- The CLI ships as platform-specific native binaries, with a Rust CLI in preview.
- Permissions are one ordered list; models have variants; compaction keeps a token budget and checkpoints; MCP
  servers share pooled connections.
- Code Mode, subagents, and automations are first-class, with plugin and hook APIs around them.

Source: [OpenCode 2 docs](https://opencode.ai/v2/docs) and its release notes, read 2026-12-12.

HADAL already has the same shape in several places: one server owns the state, clients are tabs, the CLI uses the
same protocol, and compaction prunes before it summarises. The gaps are measurement, startup cost, prompt weight,
and CLI coverage.

| Item                | What changes                                                                                                                                                              | Metric                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Task benchmark      | A fixed set of 12 tasks (small edit, test fix, refactor, bug hunt, docs change, migration) run on HADAL and OpenCode 2 on the same model and engine, three runs each      | Wall time, time to first token, prompt and output tokens, cached rate          |
| Prompt diet         | Each built-in section and tool schema gets a byte budget. Unused sections move behind tool search, or render only when their module has work to do                        | Start context tokens; tokens per task                                          |
| Module diet         | Merge or remove built-ins that no session used in 30 days. Keep the tool, drop the module surface where a tool is enough                                                  | Modules loaded at start; RSS                                                   |
| Lazy loading        | Load a module's tools and routes on first use, not at server start, except the prompt and the modules a session needs to begin                                            | Spawn time; RSS; first-token time                                              |
| Server budget       | Hold spawn at 150 ms or less on a real-data copy, and RSS at 300 MB or less with one open session. Measure 1, 10, and 100 sessions                                        | Spawn time; RSS per open session                                               |
| No hidden request   | No side model for titles, classifiers, or summaries. A helper request must name its cost and show it in spend                                                             | Requests per task; output tokens                                               |
| CLI coverage        | Approvals with fields, attachments, `/stop`, model and thinking switches, `hadal run --json`, and a compact status line at 80 columns                                     | Actions that need a browser, per task: 0                                       |
| CLI start           | Lazy imports; a start that prints the session before the model list arrives                                                                                               | Time to first prompt: 150 ms or less                                           |
| Stream and recovery | Reconnect with backoff on both clients; a reattached tab gets a full view; an interrupted send retries with the same request id; a crash test kills the server mid-run    | Runs lost or with an unknown outcome, per week: 0                              |
| Archive at scale    | Archived sessions leave the live list and load a page at a time; activity moves to its own document so a message does not rewrite the catalogue; startup skips cold rooms | Initial session payload at 1,000 archived; startup time on 1,500 conversations |

### Table stakes

The 2026-12-12 peer review found four gaps that a new user checks first. They sit in this track because each one
costs time or tokens on every task.

| Gap                                                                                                                                     | What changes                                                                                                                                                                     | Metric                                                             |
| --------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| MCP core                                                                                                                                | A server-side MCP client on `pi-mcp` that reads `mcp-servers.json`, routes tools through tool search and codemode with deferred schemas, reconnects, and keeps the catalog fresh | MCP tools with no drop-in; reconnects that keep their tools        |
| LSP tool                                                                                                                                | A diagnostics tool after an edit, with settings for each language server; a language with no server is not a failure                                                             | Type errors caught before the first test run                       |
| Sandbox mode (built: `sandbox` module)                                                                                                  | Shell and codemode calls wrapped in bubblewrap on Linux: read-only, workspace-write, and full access, network off by default; a warning where bwrap is missing                   | Escapes per audit; tasks that need full access                     |
| ACP endpoint (built: `src/acp/`, `hadal acp`, `docs/acp.md`)                                                                            | A stdio JSON-RPC adapter that maps ACP sessions onto Pi Durable sessions, for Zed, JetBrains, and Neovim                                                                         | Editor-driven sessions per week                                    |
| Pi upgrade (built: automatic backup in `database-backup.ts`, `scripts/backup-db`, and `test/migration.test.ts` on a HADAL 0.29 fixture) | Pi 1.10 behind a fixture-DB migration test, with a backup step first                                                                                                             | Migration test green; user rows lost: 0                            |
| Release health                                                                                                                          | A published npm package on each release, a tag per release, and a changelog built from the release notes                                                                         | Days since the last release; npm 404s on the documented install: 0 |

The benchmark table goes in [performance.md](performance.md) with the date and the exact versions. HADAL does not
copy OpenCode's number from a blog post; the number is this machine's, on the same task.

## Track 2: the habit learner

Goal: HADAL learns the routines of the person who uses it every day, and removes repeated setup without hiding what
it changed. Busy engineers should not rebuild the same context each morning.

The loop is observe, propose, approve, apply, undo.

- **Observe.** For each person and folder, record which tools, commands, skills, modules, models, and checks a
  session used, and when. Counts and last use only, never message text. The record is a document kind keyed by
  person and folder, pruned after 90 days.
- **Propose.** When a pattern repeats, HADAL offers a change on a card. Examples: keep the test tool direct in this
  folder and move the rest behind tool search; load the deploy skill only in the infra folder; run `npm test` after
  an edit here; start this folder's sessions on the model used the last ten times; turn off a module this person
  never uses.
- **Approve.** The person sees what changes, the evidence (three uses in 14 days, say), and the undo. Nothing
  applies without a yes. A rejected proposal is not offered again for 30 days.
- **Apply.** Habits are settings with a scope: this session, this folder, this person, or everywhere. They show in
  the Extensions sheet with their reason and an off switch. An approved habit is visible in the change log.
- **Undo.** One tap restores the previous exposure. A habit that is not used for 30 days expires.

What may be automatic, and what may not:

- **Automatic:** which built-in modules and tools are exposed, which skills and prompt sections load, which model a
  folder starts on, and which learned check runs after an edit. All are reversible exposure changes.
- **Approved, never automatic:** turning on a drop-in's code, widening a permission, adding a net new command or
  hook, or changing an `AGENTS.md`. These need the owner's yes each time.

Hooks come from repetition, not generation. If a person runs the same check after an edit three times, HADAL
proposes a hook that runs it. A proposed hook is a named template the person can read, not generated code. A new
drop-in is drafted only when the person asks for one, and arrives off.

| Item             | What changes                                                                                                        | Metric                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Habit record     | Per person and folder: counts and last use of tools, commands, skills, modules, models, and checks. No message text | Storage per person: bounded; tokens added to a prompt: 0 |
| Suggestions      | A card with evidence, scope, and undo; at most 3 open at once                                                       | Accepted / proposed; a proposal a person undoes: 0       |
| Context exposure | Tools and skills load by habit and task, not only by a static list                                                  | Prompt tokens per session; tool calls per task           |
| Learned hooks    | A repeated manual check becomes a proposed hook template                                                            | Manual repeats removed per week; false runs: 0           |
| Habit expiry     | An unused habit expires and says so                                                                                 | Stale settings after 30 days: 0                          |

The failure mode to watch: a habit that is wrong but plausible. Every proposal names its evidence, and the person
can see what context a session loaded in `/context`.

## Track 3: the extension store and the Pi ecosystem

Goal: a person finds, reads, installs, and updates an extension in under a minute, and knows what it can reach
before it runs.

The gallery already installs from a reviewed index, pins every file by SHA-256, starts drop-ins off, shows updates
as a diff, and reports a revoked version. This track makes it a store.

- **A shipped index.** `site/gallery/index.json` publishes at `https://t-crypt.github.io/hadal/gallery/index.json`,
  and `DEFAULT_INDEX` reads it. It starts with the tested examples: clock, word count, read page, quiet note,
  server status, no force-push. The index is generated from `docs/examples/` by
  `scripts/build-gallery-index.mjs` and checked by tests, so the store cannot drift from the code.
- **A community index.** Entries arrive by pull request to an index repository. Review checks what an entry
  declares against the module as it loads, scans what it can reach, and pins the commit and file hashes. A
  revocation is a one-line entry and reaches installed copies on the next check.
- **One place for themes.** Themes already install from the same index. The store shows a theme in its own colors
  before install, and applies nothing until the person chooses it.
- **The Pi ecosystem.** HADAL modules are Pi Durable extensions, not Pi CLI plugins. Pi CLI plugins do not run
  unchanged. The store should still be the place a Pi user looks:
    - Skills and `AGENTS.md` instructions work as they are; list them.
    - MCP servers work through Pi's MCP client; list them with a tested badge.
    - Pi CLI plugins get a compatibility page: what runs, what needs a port, and what cannot work. Porting notes
      name the old hook or tool and its Pi Durable replacement.
    - A Pi package with no HADAL path is listed as "not yet" with the reason, not hidden.
- **Trust at a glance.** Each entry keeps what it can reach, who wrote it, the pinned commit, and what changed
  since the installed version. The install question stays one screen.

| Item              | What changes                                                                       | Metric                                                      |
| ----------------- | ---------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Shipped index     | The store lists first-party, tested extensions on a fresh install                  | Entries listed at first start; broken entries: 0            |
| Community review  | An index repository with checks that use HADAL's own parser                        | Entries that pass review first time; review time per entry  |
| Pi directory      | A page per Pi package: works, needs a port, or cannot work, with the reason        | Packages with a verdict; broken ports reported per month: 0 |
| Install to work   | From Discover to a working extension, with the code read first                     | Median time; installs that fail a hash check: 0             |
| Updates and trust | An update shows its diff and its new declarations; a revocation turns a module off | Revoked versions still on after 24 hours: 0                 |

## Track 4: closer to the model

Goal: local models spend tokens on the work, not on the harness.

- **Prefix discipline.** The system prompt stays byte-stable for a session. The date, the objective, and the budget
  go last. A test asserts every request starts with the one before it.
- **Anchored edits (built: `anchored-edit` module).** An optional edit style replaces one line by its text, 12-character trimmed-line hash, and replacement, with `read` showing `LINE#HASH|TEXT`; unique anchors, overlap refusal, one atomic write, and a JS/TS syntax gate before writing. Exact text stays the default; the anchored-edit module's `style` setting is an explicit owner override, and a profile's `editStyle` selects the style per session when the module setting is untouched ([profiles.md](profiles.md)). Metric: edit success rate and tokens per edit on the 12-task set, exact against anchored on the same model.
- **Prune, then summarise.** Extend live pruning: a read of a file since edited, a repeated call's earlier output,
  an error whose fix is known, and old soundings each become a stub with a recall handle. Regret is measured:
  recalls per hundred prunes.
- **Profiles per architecture (built: `src/server/profiles/`).** A table maps the served model's architecture
  (`general.architecture`/owner metadata, expert count, context) to a profile: thinking defaults per role, tool-repair
  strictness, loop-guard repeats, read limit and outline budgets, compaction thresholds derived from the served
  context, append-only prompt tail note, and fork policy. Owner overrides live in `~/.hadal/profiles/*.json`, checked
  on next use with strict validation and safe fallback; unknown architecture selects `default`. A new architecture is
  one row. Inspect with `npm run profiles -- --model provider/modelId` ([docs/profiles.md](profiles.md)).
- **Harness config (built: `src/server/harness/`, `src/cli/harness.ts`, `hadal harness`, [harness-config.md](harness-config.md)).** One canonical `harness.yaml` holds roles, skills, MCP servers, permissions and policies with strict validation and safe defaults; HADAL's MCP runtime merges it under `mcp-servers.json`, and exporters render MCP configs and role Markdown for Pi, OMP, Claude Code, OpenCode, Codex, Empryo and HADAL. Homelab's bridge exports its current files into it and its apply scripts prefer the HADAL CLI with a fallback. Metric: harness files rendered from one source; legacy file regressions: 0. Remaining homelab renderers are listed in the guide.
- **Tool-call conformance (built: `src/conformance/`).** 40 scripted calls through the endpoint's normal
  OpenAI-compatible chat-completions tool protocol: single, parallel, nested arguments, long strings, unicode, a call
  after thinking, and a call after a tool error. Scores the pass percentage with valid and malformed call counts,
  per-category results and a stable JSON report; a model gets a role only above the threshold the operator sets with
  `--min-score`. Never loads a model. Runs in `model-smoke` before an alias is published ([docs/conformance.md](conformance.md)), and a separate CI job runs the localhost fixture suite without a model.
- **Constrained tool calls (experimental).** Constrain decoding of the call to the tool's JSON schema where the
  engine supports grammars. Metric: malformed calls and repairs per 100 calls. Stop if decode slows by more than the
  repairs save.
- **Speculative read-only prefetch (experimental).** While the model generates, run the reads the ledger predicts.
  Read-only tools only. Metric: hit rate, wall time per turn.
- **Run ledger and metabolism (built 2026-12-23: `src/server/ledger/`, built-in `ledger` module, `hadal ledger`).**
  `ledger.sqlite` records run outcomes, tokens/cost, task kinds, tool failures, repairs, retry/fix links, approvals, and
  recall hits with redacted signatures and no prompt text; bounded retention, non-blocking queue, deterministic review,
  optional local-only idle-gated model review, owner-approved proposals (memory lessons apply through Memory; profile
  and skill notes stay recorded notes), weekly before/after metrics, owner-only `/api/x/ledger/` routes, and health.
  Details: [ledger.md](ledger.md). Tests: `test/ledger.test.ts`.

## Track 5: many workstations

Goal: one server, several engines, each request to the engine that can serve it best.

- **Endpoint registry (built 2026-12-23: `src/server/endpoints/`, built-in `endpoints` module, `hadal endpoints`).**
  Strict `<data folder>/endpoints.json` with schema version, name, base URL, key reference (`none`, env, request-time
  command, or env with command fallback), optional models and headers, concurrency, locality, timeout, and health
  options; resolved keys stay in a bounded memory cache and never appear in status, logs, or provider config. Endpoints
  register as `endpoint-<name>` OpenAI-compatible providers. Health checks, `/models` discovery with timeouts, and
  backoff state (`healthy`/`degraded`/`unavailable`) are reported through owner-only `/api/x/endpoints/` routes and CLI
  JSON. Details: [endpoints.md](endpoints.md). Tests: `test/endpoints.test.ts`.
- **Routing (bounded first version built).** `EndpointRegistry.select`/`acquire` rank endpoints serving the model by
  healthy state, room, session/model cache affinity, wait estimate, locality, and name. `installEndpointLane` takes a
  fair slot for requests on an endpoint provider, and moves set `moved`/`movedFrom` in selection and lease results.
  Transparent cross-endpoint re-routing inside one Pi AI provider remains deferred; each endpoint is its own provider.
- **Queueing (built).** Per-model fair queues grouped by person with round-robin service, endpoint concurrency limits,
  wait positions and estimates, abort cleanup, and bounded waiters.
- **Failure handling (built for the registry and endpoint lane).** An endpoint that fails health checks leaves
  rotation and its queued requests retry another eligible endpoint or fail with an actionable reason; in-flight
  requests finish on their original endpoint.
- **Berth and ModelHelm delegation (built boundary).** Berth's loopback gateway, `berth key` command, and read-only
  `berth status --format json` lease/engine snapshot are wired. ModelHelm's verified MCP stdio contract and adapter
  boundary are recorded without inventing an HTTP gateway.
- **Removing the one-GPU wording.** No doc, page, or comment claims a single card.

## Track 6: the code dashboard and the profile

Goal: a person sees what they spent, what they shipped, and how their models behave, in one place.

- **Usage ledger (foundation built 2026-12-23: `src/server/ledger/`).** Tokens in, out, cached, and written; cost;
  runs; failures; and per-model/task-kind summaries are in `ledger.sqlite`; time to first token and per-request hourly
  and daily rollups remain for this track.
- **A contribution calendar in HADAL's style.** One square per day for 53 weeks, sized by commits, tokens, runs, or
  spend. Bell depths, with the signal colour for the best day.
- **Commits.** Counts from the session's folder and worktrees, attributed by author, per day. A commit a HADAL
  session made is marked.
- **Model and engine figures.** Per model: requests, tokens, cache hit rate, average time to first token, tokens a
  second, failures. Per engine: load and queue time. This is the page a person checks before choosing a model.
- **Profile settings.** Name, avatar, colour, signature, session defaults, notifications, and what others see.
  Spend stays owner-visible unless the person shares it.

Data shape: a document kind for daily rollups, keyed by person and day, written by the request path; a view
computed at read time for a range. No stored total-only aggregates, so a change to what is counted can be
recomputed.

## Track 7: secrets that never reach the model

Goal: a token pasted into a session is kept, used by commands, and never sent to the provider or stored in plain
text. Design and the first slice: [design/secrets.md](design/secrets.md).

- **Named values.** A paste becomes `[npm token]`, encrypted at rest with a key in the data folder.
- **Use without seeing.** Commands get the value in their environment; the model reads the name only.
- **Masked everywhere it shows.** Tool output, later messages, session titles, and the CLI.
- **Metric:** plain-text hits for a saved value in the database, the logs, and the provider request: zero, checked by
  a test that greps for it.

## Track 8: sessions that work together

Goal: a live session knows what other sessions are doing, avoids overlapping edits, can move to another worktree
without ending its run, and can ask another live session when the work needs it. A person stops being the relay
between agents.

What already exists: linked sessions and Agent Teams (`linked-sessions.ts`) send a message from one session to another,
and a run's end reports itself. The session list already carries busy, waiting, approvals, people, model, chat, and
limits. This track generalizes that path beyond a team, adds presence and claims, and makes a worktree switch a live
operation.

- **Presence.** A session can read a safe summary of the other sessions it may see: id, title, folder, worktree,
  branch, model, state (working, waiting for a person, waiting for a limit, quiet), the tool it is in, and when it
  last changed. The same access checks as the session list apply; a person's scoped sessions stay within their scope.
- **Claims.** Before an edit or a write, a session can claim a file or folder for a short time. Other sessions see the
  claim and are warned before they write there; the session list shows the claim. Claims are advisory and expire:
  git's index and the file's contents remain the truth, and a claim never overrides a person. A stale claim is dropped
  after the session ends or its lease expires.
- **Worktree switch.** A running session can move from one git worktree of its repository to another without ending
  its run or losing its transcript. The current tool call finishes first; the new folder and branch are resolved and
  checked before the switch; uncommitted work in the old worktree is left as it was, or the switch is refused. The
  model is told the new path, and every open client sees the move.
- **Messages between live sessions.** A tool sends a short message to another session that is running, waiting, or
  working in the background, by id. The target gets it through the same path as a linked session: fenced, attributed,
  never a slash command, with the target's steering and approval checks. A reply comes back as a new message, not as
  a shared transcript. The first message to a session outside the sender's team needs the owner's consent or a
  folder policy.
- **Wait and watch.** A session can wait for another session to finish, fail, or need a person, instead of polling the
  list. A watched change (a run ended, a file changed in a shared worktree, a claim released) is delivered as one
  compact event that says what changed; the session decides to re-read. Replies and watches have round and cost caps,
  so two agents cannot talk in a loop.
- **Background sessions.** The same presence, message, and watch rules cover background runs, not only linked teams:
  a session can see that a background session is still working, ask it a question, or wait for its end report.

Safety:

- **Access first.** Every presence read, message, claim, and watch applies the same `canSee`, role, and scoped-session
  checks as the list and the room. A message never carries a transcript the sender could not read.
- **Messages are data.** They are fenced and attributed, and the target's model must treat them as a request. They
  never become commands, prompts, or tool calls.
- **No silent autonomy.** Messaging and claims are off by default for a session; presence is on. A person turns them
  on for a folder or a session, and sees the messages and claims in the activity log.
- **Loops have a stop.** A reply chain has a maximum number of rounds and a spend cap; a message to a session that
  already replied to the same request is refused. A person can stop a chain from the session list.
- **A switch is transactional.** A worktree switch moves no file and discards no uncommitted work. If the target is
  dirty, missing, or not a worktree of the same repository, the switch fails with the reason and the run stays where
  it was.
- **Claims are not locks.** A claim warns and orders work; it never blocks a person, a check, or git. A session that
  ignores a claim is visible in the activity log.

| Item            | What changes                                                                 | Metric                                                      |
| --------------- | ---------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Presence        | A safe live summary of the sessions a session may see                        | Stale presence over 30 seconds; sessions listed             |
| Claims          | A file or folder claimed for a short lease, with a warning before a write    | Conflicting writes per week; stale claims after an end: 0   |
| Worktree switch | A live run moves to another worktree of its repository                       | Switches; runs lost: 0; uncommitted files lost: 0           |
| Messages        | A message and a reply between live sessions, through the linked-session path | Delivered; loops blocked; unapproved cross-team messages: 0 |
| Wait and watch  | Wait for an end, a failure, or a person; one event per change                | Waits that finish; polling calls removed                    |
| Background      | Presence, messages, and waits for background sessions                        | Background sessions seen; end reports delivered             |

A design note comes before code. The first slice is presence and wait, read-only. Claims follow. Messages and worktree
switching need the riskiest checks, so they come last.

## Research intake

Leads from Hugging Face's paper index (read 2026-11-17, all unverified here). Each is a candidate experiment, with
the metric named before the work starts.

| Paper                                                                                                                 | Date       | What it suggests                                                          | Experiment                                                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ---------- | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [SWE-Pruner: Self-Adaptive Context Pruning for Coding Agents](https://huggingface.co/papers/2601.16746)               | 2026-01-23 | The agent decides what to prune from its own task state, not a fixed rule | Compare a model-chosen prune set against the rule-based pruner on the same task: tokens per task, regret |
| [SWE-Pruner Pro](https://huggingface.co/papers/2607.18213)                                                            | 2026-07-20 | The model already knows what to drop; ask it, cheaply                     | A single tool call asking for prune candidates, timed against the rule set                               |
| [LMCache](https://huggingface.co/papers/2510.09665)                                                                   | 2025-10-08 | A KV cache layer shared across sessions and engines                       | Measure prefix reuse across sessions on one engine before building anything                              |
| [LatentRemedy](https://huggingface.co/papers/2610.18014)                                                              | 2026-10-13 | Non-prefix KV reuse for multi-agent work                                  | Only if subagents share long context: hit rate, wall time                                                |
| [Hearsay: Can an Auditor Trust the Record a Deployed Agent Harness Writes?](https://huggingface.co/papers/2609.32495) | 2026-09-26 | The run record needs to be auditable                                      | Shapes the run ledger's fields and immutability                                                          |

A lead earns code only after a task-set comparison on this machine.

## Milestones

Each ends in a check a reviewer can run.

1. **Benchmark.** The 12-task set runs HADAL and OpenCode 2 on the same model and engine, three times each.
   Check: the table in performance.md has dates, versions, and every median.
2. **Slim baseline.** Spawn, RSS, start context, and CLI start stay within the Track 1 budgets on a real-data copy.
   Check: one script prints all four, before and after.
3. **Habit loop.** HADAL proposes one exposure change from three real uses, the person approves it, and one tap
   undoes it.
   Check: a scripted week of sessions produces the proposal, and the prompt after approval is smaller.
4. **Store.** A fresh install lists the shipped index, installs one extension at its pinned files, and shows an
   update as a diff.
   Check: install, update, and revoke against a copy of the index.
5. **CLI parity.** A person can finish a task from the CLI without opening a browser, approvals and model switches
   included.
   Check: the 12-task set runs from `hadal cli`, with exit codes.
6. **Endpoint registry.** Two engines behind one server, routing by model and cache, health and queue state visible.
   Check: a run on engine A, a tool call, and a second run on engine B, with the swap shown.
7. **MCP core.** One server from `mcp-servers.json` reaches the agent through tool search, survives a restart, and
   names a dead server.
   Check: point at a test MCP server, stop it, start it, and call a tool.
8. **Sandbox mode (built: `src/server/sandbox.ts`, `src/server/extensions/sandbox.ts`, `docs/sandbox.md`).**
   A bash call runs workspace-write with the network off, and a call that leaves the workspace fails with a reason.
   Check: write inside the folder, read outside it, and try a network call in each mode (`test/sandbox.test.ts`).
9. **Release health.** A release publishes to npm, tags the commit, and has a changelog.
   Check: install the published version in a clean folder and run `hadal cli --help`.
10. **Live sessions.** Two sessions in one worktree: one claims a file, the other sees the claim before writing; one
    sends a message and gets a reply; one switches worktrees and finishes its run.
    Check: the activity log names each claim, message, and switch; no uncommitted file is lost.

## Decision, 2026-12-23: aether-harness

`aether-harness` was the research prototype for a second local-first durable harness. Two pieces to keep are already in HADAL, and building a separate implementation would duplicate the server, log, approvals, and update path:

- **Anchored edit engine: folded in.** Line text plus the 12-character trimmed-line hash, unique resolution, overlap refusal, BOM/CRLF preservation, one atomic write, and the JS/TS syntax gate live in `src/server/anchored-edit.ts` and the built-in `anchored-edit` module, selectable by its explicit `style` setting or a model profile's `editStyle` ([profiles.md](profiles.md)).
- **Map index: replaced.** HADAL keeps no persistent symbol graph. `read` returns the bounded structural outline of the unread tail ([features/tools.md](features/tools.md), `read.outlineLineBudget`/`outlineByteBudget`), and repository search, outlines, and call context come from the configured `codebase` MCP tools when available; the aether research notes remain the historical evidence, not a second index to maintain.

**Recommendation:** archive the `aether-harness` repository as a read-only reference after one final note in its README and `docs/decisions.md` that points to HADAL's anchored-edit engine, profile `editStyle`, read outline, and `codebase` tools and says its research notes stay as the record. The repository owner (the operator with admin rights on GitHub) adds that note and archives the repo; this decision does not modify or archive it. Do not delete the research documents, and do not port further aether prototypes into HADAL unless a measured task needs one. Aether's daemon/socket split, durable log, and policy engine are either already HADAL's or out of scope.

## Non-goals

- A second harness inside the CLI. The CLI is a client.
- Turning on code, widening permissions, or changing prompts without a person's yes.
- A hosted service or an account system beyond the local one.
- Copying another product's dashboard. The figures are HADAL's own, in HADAL's look.

## Upstream follow-ups (2026-12-23)

HADAL's fork base is Pi Pocket 0.28.2. The 2026-12-23 port took the small security and correctness fixes that fit
this codebase:

- Linked-session answer reads (`LinkedSessions.read`, `team read`): requester, family, and audience authorization is
  rechecked after the final wait; reports keep head and tail with pinned report references; output-limit replies keep
  their text and carry a notice; `read` accepts length-stopped answers (upstream dda43cc2 / merge 8510cf52, f1cc4dd4 /
  84428f6f, 60d1dfc7).
- Markdown file links with fragments and line suffixes open the local file (upstream PR #652, head bbf35008).
- `--socket PATH` / `HADAL_SOCKET`: a Unix socket listener for a reverse proxy, with folder ownership and mode checks,
  stale-socket replacement, cleanup on stop, clear errors for missing and overlong paths, and no TCP fallback
  (upstream PR #339, head 9342e6ca, plus b706d641 and 20a46a34).
- Artifact bundles inject a scheme-less `<base>` so assets still load behind a TLS-terminating proxy (upstream PR
  #554, 3b7c8714 / 411264e8).

Still upstream-only and not ported, tracked as feature work rather than one-for-one fixes: Relay chat bridges
(Discord, Telegram, Slack, Matrix, HTTP JSON, RSS), Pocket Surfaces, Gondolin micro-VM sandboxes, Hush and local
voice, Antigravity subagent runs, Total Recall (`transcript_search` / `transcript_read`), session cleanup and purge
tools, the worktree rewrite, and core secrets. Pi 1.10 migration remains its own step; the port keeps HADAL's
existing extensions and behavior.
