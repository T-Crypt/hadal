# Working note 2026-12-13: upgrading HADAL to Pi Pocket 0.34.0

HADAL runs Pi Pocket 0.28.2. Upstream is at 0.34.0 and runs Pi 1.10.0. This note records why
`main` is red, what upstream changed, and the plan to upgrade. Every number comes from a command
run today against `T-Crypt/hadal` and `TannerMidd/pi-pocket`.

## 1. Why main is red

Two separate failures, both on `main` today.

1. The head of `main` (`36efbcd`, the merge of Dependabot PR #25) fails at `npm ci` with
   `ERESOLVE`. The grouped bump set `typescript` to `^7.0.2` and the seven `@earendil-works/*`
   packages to `1.9.0`. `typescript-eslint@8.75.0` accepts `typescript >=4.8.4 <6.1.0`, and npm
   shows 8.75.0 as the newest release of that line. No release of it accepts TypeScript 7. Nothing
   after `npm ci` runs. Run: <https://github.com/T-Crypt/hadal/actions/runs/49081394360>.
2. The run before it (`b61c943`, the merge of PR #26) failed in `npm test`.
   `test/subagents.test.ts` "reports taken out of the queue by something other than a person go
   again, and reach HADAL once" failed on both matrix legs: `Error: Timed out waiting for sent
again, waiting`. 1636 passed, 1 failed. Run:
   <https://github.com/T-Crypt/hadal/actions/runs/49060006154>.

Badges read from `img.shields.io` at 09:15 MST: `ci | failing` (true), `release | v0.30.0`,
`npm | v0.30.0`, `downloads | package not found or too new`. The last one is npm's lag:
`api.npmjs.org/downloads` returns `package @tcrypt/hadal not found` for a package published at
03:23 UTC today. It fills in by itself.

Repo setting changed today: the ruleset `main requires green CI` (id 29418965, active) requires
`checks (22.19)`, `checks (24)` and `analyze (javascript-typescript)` before a merge into `main`.
No bypass actors. Remove it with `gh api -X DELETE repos/T-Crypt/hadal/rulesets/29418965`.

While `npm ci` is broken on `main`, every new branch inherits the failure, so a docs-only pull
request is red. The dependency fix comes first.

## 2. What HADAL runs today

HADAL started from Pi Pocket 0.28.2, commit `2337a25` (2026-11-11), in its first commit
`49b8ebc` (2026-11-16). That first commit has no parent, so git cannot merge upstream today.

Upstream is at 0.34.0 (2026-12-11): 952 commits, 187 merged pull requests and 17 authors since
0.28.2, and 866 of those commits are Tanner Middleton. HADAL has 86 commits since its first one.
Upstream `src/server` is 405 files; HADAL has 319. 116 of upstream's files do not exist here.

Divergence, measured with `git diff --name-only` from `2337a25` to each head, with a `hadal` to
`pi-pocket` name map:

| Area                | upstream changed | HADAL changed | both | identical now |
| ------------------- | ---------------- | ------------- | ---- | ------------- |
| `src/server`        | 237              | 178           | 92   | 112           |
| `web`               | 143              | 96            | 63   | 40            |
| `test`              | 292              | 165           | 85   | 28            |
| `docs`              | 44               | 97            | 32   | 12            |
| `site`, `docs-site` | 17               | 35            | 13   | 5             |

206 of the 704 shared paths are byte-identical today. HADAL is not a rename away from upstream:
the interface rebuild, `web/sheets` and the server extensions are real changes.

## 3. What upstream shipped since 0.28.2

Per release, from the upstream GitHub release notes (`gh release view -R TannerMidd/pi-pocket`).

- **0.29.0** (Nov 15): Relay for Discord, Telegram, Slack, Matrix, HTTP JSON and RSS, with files and
  images. A hung command stops after 15 quiet minutes. A stalled helper is reported at 30 minutes
  and stopped at 60. Session memory, stacked quotes, Schedules editor.
- **0.30.0** (Nov 21): Windows and macOS installers with their own Node. Opens like an app.
  Background tasks on macOS and Windows. Delete artifacts, clean up archived sessions. A phone tab
  reconnects by itself. Pi 1.6.
- **0.31.0** (Nov 28): Pocket Surfaces (interactive agent cards, live, also over chat). Gondolin
  micro-VM sandboxes. Classifier Hub with the local Pulse Nano model. One-click LANCET Guard
  install. Places navigation. Pi 1.7.
- **0.32.0** (Dec 4): assistant mode, two local voice models (Hush), one sheet to manage them,
  Antigravity as a subagent.
- **0.33.0 to 0.33.2** (Dec 5 to 9): Agent Teams lead and a shared work bar, Hush Accurate, a
  per-model auto-compaction threshold, artifact version download, kept error details, recovered
  worker reports.
- **0.34.0** (Dec 11): Total Recall (`transcript_search` and `transcript_read` after a compaction,
  with `e#id` links back to the source turn), Show thinking Off/Folded/Open, Antigravity runs in
  their chat, and a family of fixes where a stop, restart or crash lost a message or report.
  Codemode caps of 200 calls and 20 approvals per script. Pi 1.10.

Security fixes worth taking: a ReDoS fix and one-use wait keys in Surfaces, a re-check of
linked-session read authorization after the last await, refusal of any secret shorter than four
characters because it cannot be masked, a secret pre-scan in the classifier path, and `flushDir` so
a rename survives a power loss. Pi also carried `cross-spawn`, `minimatch` and `undici` security
bumps. HADAL already pins `undici` 8.14.1 and `minimatch` 11.0.12, so those are not open here.

## 4. What HADAL does not have

The 116 upstream `src/server` files HADAL lacks, grouped:

| Group                               | Files    | Notes                                                                                                                                |
| ----------------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Relay chat bridges                  | 15       | `extensions/pocket-relay/*` with discord, slack, telegram, matrix, http and rss connectors                                           |
| Pocket Surfaces                     | 14       | `extensions/surfaces.ts` and `surfaces/*`                                                                                            |
| Gondolin sandboxes                  | 8        | `extensions/gondolin/*`                                                                                                              |
| Voice                               | 10       | `extensions/hush/*`, `extensions/pippen-voice/*`                                                                                     |
| Antigravity                         | 10       | `extensions/antigravity/*` and its pi-worker hooks                                                                                   |
| Classifier Hub and local classifier | 8        | `extensions/classifier-hub.ts`, `local-classifier/*`, `classify.ts` and related                                                      |
| Recall and compaction evidence      | 4        | `transcript-recall.ts`, `compaction-evidence.ts`, `turn-notes.ts`, `prompt-replay.ts`                                                |
| Storage and cleanup                 | 4        | `session-cleanup.ts`, `session-compact.ts`, `managed-storage.ts`, `sqlite-purge.ts`                                                  |
| Support code split out of `app.ts`  | about 35 | `app/host-factory.ts`, `commands/{queue,sessions,fork}.ts`, `processes.ts`, `deadline.ts`, `secrets.ts`, `socket-path.ts` and others |

HADAL has 30 `src/server` files upstream does not: `accounts.ts`, `agents.ts`, `brand.ts`,
`context-meter.ts`, `credential-file.ts`, `env.ts`, `folder-lock.ts`, `gpu.ts`, `hosts.ts`,
`model-origin.ts`, `sent-at.ts`, `ssh-env.ts`, `subagent-policy.ts`, and the extensions
`bash-timeout`, `hosts`, `loop-guard`, `pruner`, `quiet-shell`, `read-economy`, `read-first`,
`routers`, `today`, `todo` and `tool-repair`. The upgrade keeps all of them.

## 5. The upgrade, in two steps

### Step 1: move HADAL to Pi 1.10.0

I installed Pi 1.10.0 over `origin/main` with TypeScript 6.0.3 in the worktree
`/home/tcrypt/hadal-mig110`. `npm install` resolves in 5 seconds with no peer conflict.
`npm run check` exits 2 with **14 type errors in 11 files**. That is the visible API gap.

| File                                                                              | What Pi wants                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/commands.ts:1846`, `src/server/resend.ts:154`                         | Pi 1.6.1 renamed the transaction form of submit: `Conversation.submit(tx, draft)` is `admit(tx, draft)`.                                                                                                                                      |
| `src/server/extensions/codemode.ts:379,389,396`, `read-economy.ts:58`             | Pi 1.6.1 tagged tool parks: return `{ kind: "sleep", ... }` or `{ kind: "wait", ... }`, and tell a park from a result by `returned.kind`.                                                                                                     |
| `src/server/extensions/goals.ts:42`                                               | `onYield` hook results are tagged: `{ kind: "continue", continue }`.                                                                                                                                                                          |
| `src/server/extensions/pip.ts:761`, `pruner.ts:16`                                | `beforeCompact` results are tagged: `{ kind: "decline" }` or `{ kind: "summary", summary }`.                                                                                                                                                  |
| `src/server/ssh-env.ts:139`, `extensions/hosts.ts:215`, `test/ssh-env.test.ts:44` | Pi 1.8.0 requires `flushDir(path, context)` on the execution environment. HADAL's is the SSH one, so upstream has no code to copy. Open the directory with `O_DIRECTORY` and fsync it, and answer `not_directory` for a path that is not one. |
| `src/server/projection.ts:737`                                                    | The `ClientToolSlot` shape changed.                                                                                                                                                                                                           |

Steps, each with the check that proves it:

1. Branch from `main` after the dependency fix. Set the seven Pi packages to `1.10.0` and
   `typescript` to `^6.0.3`. Regenerate `package-lock.json`.
2. Fix the 14 type errors. The tagged parks, tagged hook results and `admit` rename are
   mechanical. `flushDir` on `SshExecutionEnv` is the real work; `test/ssh-env.test.ts` runs Pi's
   own environment conformance suite and will say if it is wrong.
3. Run `npm run check`, `npm run check:web`, `npm run lint`, `npm run format:check` and `npm test`.
   Expect runtime failures the types cannot see: parks, hook results, and the storage changes in
   Pi 1.6.0 and 1.8.0 (`Storage.commit` takes a group of batches, indexed strings are stored as
   plain text, and `SqliteStorage` moves to schema version 3).
4. Test the data upgrade on a copy, never on the live folder. Pi 1.9.0 makes `pi.live` version 4,
   and Pi 1.6.0 makes `pi.tool` version 4 and `pi.generation` version 3. A database written by
   them does not open in an older build, and upstream's 0.34 notes say 0.33 cannot start on the
   upgraded data. Copy `~/.hadal` to a scratch folder, point the migrated build at the copy, run a
   session and a compaction, then confirm `hadal.sqlite` opens and the session list is intact.
   Keep the copy until the operator says otherwise.

Not checked by this note: `npm test` on Pi 1.10, runtime behaviour of parks and hooks,
`check:web`, and an install from the npm tarball.

### Step 2: merge each upstream release

Once HADAL runs Pi 1.10, the remaining upstream code comes in release by release.

1. Add one commit that gives HADAL's first tree a parent, upstream 0.28.2:
   `git commit-tree 49b8ebc^{tree} -p 2337a25 -m "HADAL started from Pi Pocket 0.28.2"`. This
   changes no file. Today the commit is `7fae0a6` on the local branch `sync-base`.
2. Merge that commit into HADAL with one empty-content merge:
   `git merge -s ours --allow-unrelated-histories sync-base`. The tree does not change. This is
   the only rewrite of HADAL's history, and it adds a parent; it moves nothing.
3. Merge upstream releases in order, one merge each: `284559cd` (0.29.0), `071c2d4` (0.30.0),
   `96a2644` (0.31.0), `86a9ba4` (0.32.0), `217d1f3` (0.33.0), `371c2a3` (0.33.2), `88de83a`
   (0.34.0). After step 2, git handles each as a normal merge.

Conflict counts, each release merged alone onto the same base, so they are cumulative and an upper
bound. Resolving them in order makes each step smaller.

| Release | conflicted files | paths the merge touched |
| ------- | ---------------- | ----------------------- |
| 0.29.0  | 40               | 144                     |
| 0.31.0  | 112              | 501                     |
| 0.32.0  | 135              | 646                     |
| 0.33.0  | 204              | 755                     |
| 0.34.0  | 211              | 785                     |

At 0.34.0, 330 upstream files come in clean as additions, 164 change clean, 80 delete clean, 160
are changed on both sides, 47 are files HADAL deleted and upstream changed (mostly
`test/*.test.ts`), 3 are site images upstream deleted, and 1 is an add/add (`docs/running.md`).

Of the 155 files with inline hunks, **zero** resolve to "branding only" after normalising
`Pi Pocket`, `pi-pocket`, `PI_POCKET` and `HADAL`. Every real conflict is a content conflict. That
is why the merges go release by release, not as one large merge.

Rules that keep a merge cheap:

- `src/server` follows upstream. Take their version of code HADAL did not change; merge by hand
  where both changed a file. Keep HADAL's 30 unique files.
- `web/` is HADAL's design. Take upstream's server-side contract changes and new panels only after
  a look. Do not let a merge rename Lantern back.
- Branding, `README.md`, `SECURITY.md`, `docs-site/`, `site/` and the docker files stay HADAL's.
- Keep the internal names upstream uses: `PI_POCKET_DIR`, `PI_POCKET_GUARD`,
  `PI_POCKET_SESSION_CACHE`, `types/pocket.d.ts`. Renaming them makes every later merge harder.
  `env.ts` already renames `~/.pi-pocket` to `~/.hadal` once, with a link back.
- Each release merge gets its own pull request, with `npm run check`, `npm run lint` and `npm test`
  green in it.

## 6. Order of work

1. Fix the dependencies so `main` is green: return `typescript` to `^6.0.3` and the Pi packages to
   `1.5.2`, regenerate the lockfile, and ignore TypeScript major bumps in `dependabot.yml`.
2. Fix the `subagents.test.ts` flake so the new gate is trustworthy.
3. Start the Pi 1.10.0 upgrade branch. Land the 14 type fixes and the `flushDir` work with the full
   gate green.
4. Merge upstream releases in order, one pull request each, starting with 0.29.0.
5. Pick the subsystems to take next from section 4. Cheap and useful: `socket-path.ts` (a Unix
   socket for a reverse proxy, which fits the tailscale-only rule), `session-cleanup.ts`,
   `artifact-download.ts`, the 0.34 stop and restart fixes, and codemode caps. Relay, Surfaces,
   Gondolin and voice each want their own plan.
