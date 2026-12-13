# Working note 2026-12-13: upstream Pi Pocket, and how to bring it into HADAL

Survey and plan. Written from the repository on aphotic and from `gh` against
`github.com/T-Crypt/hadal`. Numbers are from those commands, not remembered.

## 1. Why main is red

Two unrelated failures. Both are on `main` today.

1. Head of `main` (`36efbcd`, merged Dependabot PR #25) fails at `npm ci` with `ERESOLVE`.
   The grouped bump set `typescript` to `^7.0.2` and the seven `@earendil-works/*` packages to
   `1.9.0`. `typescript-eslint@8.75.0` peers `typescript >=4.8.4 <6.1.0`, and npm's registry
   shows 8.75.0 as the newest release of that line, so no version of it accepts TypeScript 7.
   Nothing after `npm ci` runs. Run: <https://github.com/T-Crypt/hadal/actions/runs/49081394360>.
2. The run before it (`b61c943`, merged PR #26) failed in `npm test`, not in the checks.
   `test/subagents.test.ts` "reports taken out of the queue by something other than a person go
   again, and reach HADAL once" failed on both matrix legs: `Error: Timed out waiting for sent
   again, waiting`. 1636 passed, 1 failed. Run:
   <https://github.com/T-Crypt/hadal/actions/runs/49060006154>.

Badges, read from `img.shields.io` at 09:15 MST: `ci | failing` (true), `release | v0.30.0`,
`npm | v0.30.0`, and `downloads | package not found or too new`. The last one is npm's own
lag: `api.npmjs.org/downloads` answers `package @tcrypt/hadal not found` for a package published
at 03:23 UTC today. It fills in by itself.

Repo settings changed by this note's author: ruleset `main requires green CI` (id 29418965,
active) requires `checks (22.19)`, `checks (24)` and `analyze (javascript-typescript)` before a
merge into `main`. No bypass actors, so the owner cannot bypass either. Remove it with
`gh api -X DELETE repos/T-Crypt/hadal/rulesets/29418965`.

One consequence to know: while `npm ci` is broken on `main`, every new branch inherits it, so a
docs-only pull request is red and cannot merge. The dependency fix is the critical path.

## 2. Where HADAL came from

HADAL is a rename and rebuild of <https://github.com/TannerMidd/pi-pocket> (985 stars, weekly
Friday releases). The fork point is upstream **Pi Pocket 0.28.2**, commit
`2337a25` (2026-11-11). Proof: HADAL's root commit `49b8ebc` (2026-11-16) differs from 0.28.2 in
564 paths, which is the smallest of the 20 upstream commits in that window; 351 of the 833 shared
paths are byte-identical. HADAL's root has no parent, so git sees no shared history at all.

Divergence since then, measured with `git diff --name-only` from `2337a25` to each head, and a
`hadal` to `pi-pocket` name map:

| Area | upstream changed | HADAL changed | both | identical at HEAD |
| --- | --- | --- | --- | --- |
| `src/server` | 237 | 178 | 92 | 112 |
| `web` | 143 | 96 | 63 | 40 |
| `test` | 292 | 165 | 85 | 28 |
| `docs` | 44 | 97 | 32 | 12 |
| `site`, `docs-site` | 17 | 35 | 13 | 5 |

206 of the 704 shared paths are byte-identical today. Upstream has 952 commits, 187 merged pull
requests and 17 authors since the fork; 866 of its commits are Tanner Middleton. HADAL has 86
commits. Upstream `src/server` is 405 files, ours is 319, and 116 of theirs do not exist here.

Upstream is at 0.34.0 (2026-12-11) and runs Pi 1.10.0 with `typescript ^6.0.3`. HADAL pins Pi
1.5.2. The gap in the runtime is five Pi releases.

## 3. What upstream shipped since 0.28.2

Per release, from the upstream GitHub release notes (`gh release view -R TannerMidd/pi-pocket`).

- **0.29.0** (Nov 15): built-in **Relay** for Discord, Telegram, Slack, Matrix, HTTP JSON and RSS;
  files and images through it; a hung command stops after 15 quiet minutes; a stalled helper is
  reported at 30 minutes and its call stopped at 60; session memory; stacked quotes; Schedules editor.
- **0.30.0** (Nov 21): Windows and macOS installers with their own Node; opens like an app;
  background tasks on macOS and Windows; delete artifacts; clean up archived sessions; a phone tab
  reconnects by itself; Pi 1.6.
- **0.31.0** (Nov 28): **Pocket Surfaces** (interactive agent cards, live updates, also over
  Telegram, Slack and Matrix); **Gondolin** micro-VM sandboxes; **Classifier Hub** with the
  experimental local CPU classifier Pulse Nano; one-click LANCET Guard install; Places navigation; Pi 1.7.
- **0.32.0** (Dec 4): assistant mode, two local voice models (Hush), one sheet to manage them,
  Antigravity as a subagent.
- **0.33.0/0.33.1/0.33.2** (Dec 5-9): Agent Teams lead and a shared work bar, Hush Accurate,
  per-model auto-compaction threshold from the context meter, artifact version download, kept error
  details, recovered worker reports.
- **0.34.0** (Dec 11): **Total Recall** (`transcript_search`, `transcript_read` after compaction,
  with `e#id` citation links back to the source turn), Show thinking Off/Folded/Open, Antigravity
  runs in their chat, a large family of fixes where a stop, restart or crash could lose a message
  or report, codemode caps (200 calls, 20 approvals per script), Pi 1.10.

Security work worth having: a ReDoS fix and one-use wait keys in Surfaces, a `read` authorization
re-check after the last await in linked sessions, secret handling that refuses a secret shorter
than four characters because it cannot be masked, secret pre-scan and token windowing in the
classifier path, and `flushDir` on the storage file system so a rename survives a power loss. Pi
itself carried `cross-spawn`, `minimatch` and `undici` security bumps; HADAL already pins
`undici` 8.14.1 and `minimatch` 11.0.12, so those are not open here.

## 4. What we do not have

The 116 `src/server` paths upstream has and we lack, grouped:

| Group | Files | Notes |
| --- | --- | --- |
| Relay (chat bridges) | 15 | `extensions/pocket-relay/*` with connectors for discord, slack, telegram, matrix, http, rss |
| Pocket Surfaces | 14 | `extensions/surfaces.ts` plus `surfaces/*` (a2ui, act, bindings, patch, pending, relay, signal, store, validate, view) |
| Gondolin sandboxes | 8 | `extensions/gondolin/*` (driver, guest, guest-env, manager, patch, seed) |
| Voice | 10 | `extensions/hush/*`, `extensions/pippen-voice/*` |
| Antigravity | 10 | `extensions/antigravity/*` with its pi-worker hooks |
| Classifier Hub and local classifier | 8 | `extensions/classifier-hub.ts`, `local-classifier/*`, `classify.ts`, `classifier-activity.ts`, `extensions/run-outcomes.ts`, `extensions/relay-triage.ts`, `onnx-runtime.ts` |
| Recall and compaction evidence | 4 | `transcript-recall.ts`, `compaction-evidence.ts`, `turn-notes.ts`, `prompt-replay.ts` |
| Storage and cleanup | 4 | `session-cleanup.ts`, `session-compact.ts`, `managed-storage.ts`, `sqlite-purge.ts` |
| Plumbing split out of `app.ts` | about 35 | `app/host-factory.ts`, `app/owner-settings.ts`, `app/skills-context.ts`, `app/artifact-reads.ts`, `commands/{queue,sessions,fork,automations,message-prep,subagent-failures}.ts`, `processes.ts`, `deadline.ts`, `stall-facts.ts`, `job-supervision.ts`, `pending-approvals.ts`, `seen.ts`, `usage.ts`, `secrets.ts`, `secret-scan.ts`, `file-policy.ts`, `no-follow.ts`, `upload-content.ts`, `upload-references.ts`, `isolated-workspace.ts`, `artifacts.ts`, `artifact-download.ts`, `socket-path.ts`, `inbox.ts`, `dropin-config.ts`, `pi-only-providers.ts`, `browser/identity.ts`, `local-classifier/serialize.ts` |

HADAL has 30 `src/server` files upstream does not: `accounts.ts`, `agents.ts`, `brand.ts`,
`context-meter.ts`, `credential-file.ts`, `env.ts`, `folder-lock.ts`, `gpu.ts`, `hosts.ts`,
`model-origin.ts`, `sent-at.ts`, `ssh-env.ts`, `subagent-policy.ts`, and the extensions
`bash-timeout`, `hosts`, `loop-guard`, `pruner`, `quiet-shell`, `read-economy`, `read-first`,
`routers`, `today`, `todo`, `tool-repair`. A merge must keep all of them.

## 5. Plan A: the dependency migration (this is what unblocks CI)

Spike result, run today in the worktree `/home/tcrypt/hadal-mig110` at `origin/main` with all
seven `@earendil-works/*` packages set to `1.10.0` and `typescript` set to `^6.0.3`:

- `npm install` resolves cleanly in 5 seconds. No peer conflict.
- `npm run check` exits 2 with **14 type errors in 11 files**. That is the whole visible API gap.

| File | What Pi wants |
| --- | --- |
| `src/server/commands.ts:1846`, `src/server/resend.ts:154` | Pi 1.6.1 renamed the transaction form of submit: `Conversation.submit(tx, draft)` is `admit(tx, draft)`. |
| `src/server/extensions/codemode.ts:379,389,396`, `src/server/extensions/read-economy.ts:58` | Pi 1.6.1 tagged tool parks: return `{ kind: "sleep", ... }` and `{ kind: "wait", ... }`, and tell a park from a result by `returned.kind`. |
| `src/server/extensions/goals.ts:42` | `onYield`-style hook results are tagged: `{ kind: "continue", continue }`. |
| `src/server/extensions/pip.ts:761`, `src/server/extensions/pruner.ts:16` | `beforeCompact` results are tagged: `{ kind: "decline" }` or `{ kind: "summary", summary }`. |
| `src/server/ssh-env.ts:139`, `src/server/extensions/hosts.ts:215`, `test/ssh-env.test.ts:44` | Pi 1.8.0 made `flushDir(path, context)` required on `FileSystem`/`ExecutionEnv`. HADAL's SSH env is ours, so upstream offers no code for it: open the directory with `O_DIRECTORY` and fsync it, and answer `not_directory` for a path that is not one. |
| `src/server/projection.ts:737` | `ClientToolSlot` shape changed (a parked tool now carries its own kind). |

Steps, each with the check that proves it:

0. Optional stopgap, if the operator wants green today rather than migrated: a one-commit branch
   that returns `typescript` to `^6.0.3` and the Pi packages to `1.5.2` (the shape of the
   unmerged `fix/typescript-peer`), plus a `dependabot.yml` ignore for `typescript`. Cost: we stay
   five Pi releases behind and repeat this merge later.
1. Branch `feat/pi-1.10` from `main`. Set the seven Pi packages to `1.10.0` and `typescript` to
   `^6.0.3`. Regenerate `package-lock.json`. Add `typescript` to the Dependabot ignore list so a
   weekly bump cannot repeat today's breakage.
2. Fix the 14 type errors. The tagged-park, tagged-hook-result and `admit` renames are mechanical.
   `flushDir` on `SshExecutionEnv` needs real work on both sides of SSH (the remote daemon needs
   the same capability; `test/ssh-env.test.ts` runs Pi's own env conformance suite and will say if
   it is wrong).
3. Run the gates: `npm run check`, `npm run check:web`, `npm run lint`, `npm run format:check`,
   `npm test`. Expect runtime failures that types cannot see: parks, hook results, and the storage
   changes in Pi 1.6.0/1.8.0 (`Storage.commit` group form, indexed strings stored as plain text,
   `SqliteStorage` schema version 3).
4. Rehearse the data upgrade on a copy, never on the live folder. Pi 1.9.0 makes `pi.live` version
   4 and Pi 1.6.0 makes `pi.tool` 4 and `pi.generation` 3; a database written by them is not meant
   to be opened by an older build, and upstream's own 0.34 note says 0.33 cannot start on the
   upgraded data. `cp -a ~/.hadal <scratch>`, point one migrated build at the copy with the data
   folder override, run a session, run a compaction, then confirm `hadal.sqlite` opens and the
   session list is intact. Keep the copy until the operator says otherwise.
5. Fix `test/subagents.test.ts` "reports taken out of the queue ..." separately. It timed out on
   both legs of run 49060006154 and passed on the three runs after; treat it as a real flake, not a
   browser problem. The `feat/quick-wins` branch already carries test-hardening work in that area.
6. Rebuild and re-verify the release path (`npm run prepack`, `npm pack`, install the tarball in a
   scratch prefix) before the version bump. Not checked by this survey.

Not verified by this survey: `npm test` on Pi 1.10 (not run), runtime behaviour of parks and hooks,
`check:web`, and the npm tarball install.

## 6. Plan B: the upstream sync

The mechanism works and is cheap. It was tried today in the worktree `/home/tcrypt/hadal-syncwt`
on the branch `upstream-sync`; nothing there is pushed.

1. One commit, no file changes, gives HADAL a parent that is upstream:
   `git commit-tree 49b8ebc^{tree} -p 2337a25 -m "HADAL forked from Pi Pocket 0.28.2"` (local
   branch `sync-base`, today `7fae0a6`).
2. One empty-content merge attaches it to our line, so git can find a merge base:
   `git merge -s ours --allow-unrelated-histories sync-base` on `upstream-sync`. The tree does not
   change. This commit is the only rewrite of our history, and it adds, it does not move anything.
3. Merge upstream releases in order, one merge each:
   `git merge 284559cd` (0.29.0), `071c2d4` (0.30.0), `96a2644` (0.31.0), `86a9ba4` (0.32.0),
   `217d1f3` (0.33.0), `371c2a3` (0.33.2), `88de83a` (0.34.0). Git now does a real three-way merge.

Measured conflict counts, each release merged alone onto the same base (so they are cumulative and
are an upper bound; resolving them in order makes each step smaller):

| Release | conflicted files | paths the merge touched |
| --- | --- | --- |
| 0.29.0 | 40 | 144 |
| 0.31.0 | 112 | 501 |
| 0.32.0 | 135 | 646 |
| 0.33.0 | 204 | 755 |
| 0.34.0 | 211 | 785 |

Of the 211 conflicts at 0.34.0: 330 upstream files come in clean as additions, 164 change clean,
80 delete clean, 160 are both-modified, 47 are files our side deleted and upstream changed
(mostly `test/*.test.ts`), 3 are site images upstream deleted, 1 is an add/add (`docs/running.md`).

Of the 155 files with inline hunks, **0 resolve to "branding only"** once `Pi Pocket`, `pi-pocket`,
`PI_POCKET` and `HADAL` are normalised. Every real conflict is a content conflict. HADAL is not a
rename away from upstream; the interface rebuild, `web/sheets` (18 conflicts) and our own server
extensions are genuine divergence. That is also why the sync is worth doing in release-sized
merges rather than one big one.

Rules that keep a merge cheap and honest:

- `src/server` follows upstream. Take their version of code we did not change; merge by hand where
  both changed a file. Keep our 30 unique files.
- `web/` is HADAL's own design. Take upstream's server-side contract changes and their new panels
  only after a look. Do not let a merge rename Lantern back.
- Branding strings, `README.md`, `SECURITY.md`, `docs-site/`, `site/`, and docker files stay ours.
- Internal names stay upstream-shaped where they already are: `PI_POCKET_DIR`, `PI_POCKET_GUARD`,
  `PI_POCKET_SESSION_CACHE`, `types/pocket.d.ts`. Renaming them is what makes future merges dear.
  `env.ts` already renames `~/.pi-pocket` to `~/.hadal` once, with a link back, so the data path is
  handled without touching the env names.
- Each release merge gets its own pull request, with `npm run check`, `npm run lint` and
  `npm test` green in that pull request. A merge that cannot be green does not go in.

## 7. Suggested order

1. Dependency decision today: stopgap revert, or go to Pi 1.10 and TypeScript 6.0.3 now. The
   migration is 14 type errors plus real work on `flushDir` over SSH; the stopgap is 10 minutes and
   buys nothing.
2. Fix the `subagents.test.ts` flake so the new main gate is trustworthy.
3. Land the sync plumbing as a note plus the two commits on a branch, then merge upstream releases
   in order, one pull request each, starting with 0.29.0 (40 conflicts, mostly docs and `app.ts`).
4. Pick the subsystems you actually want next, from section 4. The cheap high-value ones:
   `socket-path.ts` (a Unix socket for a reverse proxy, which fits the tailserve rule),
   `session-cleanup.ts` plus `artifact-download.ts`, the 0.34 stop-and-restart fixes, and codemode
   caps. The big ones (Relay, Surfaces, Gondolin, voice) each want their own plan.
