# Run ledger and metabolism

The ledger is HADAL's durable record of what happened when a session worked: run outcomes, tool failures and repairs,
approvals, recall hints, and owner-approved changes. It lives in its own small SQLite file, `<data folder>/ledger.sqlite`,
beside `hadal.sqlite`. It never stores prompts, message text, or full tool output.

## What it records

| Table         | Fields                                                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `runs`        | `run_id`, `session_id` (null for private/Lantern conversations), `audience`, `model`, `provider`, `profile`, `task_kind`, `outcome` (`done`, `failed`, `aborted`), `started_at`, `ended_at`, `duration_ms`, token counts, `cost`, `error_signature`, `error_kind`, `approval_needed`, `approval_decision` |
| `tool_events` | `event_key`, `run_id`, `session_id`, `audience`, `tool`, `outcome` (`ok`, `error`, `blocked`, `interrupted`, `repaired`, `approval`), `error_signature`, `error_kind`, `repaired`, `retry_of`, `fix_for`, `approval_id`, `approval_needed`, `approval_decision`, `created_at`                             |
| `recalls`     | `event_key`, `session_id`, `audience`, `signature`, `tool`, `hit`, `source` (`hint` or `query`), `created_at`                                                                                                                                                                                             |
| `proposals`   | `id`, `fingerprint`, `kind` (`memory_lesson`, `profile_note`, `skill_note`), `target`, `title`, `body`, `evidence` (JSON), `status` (`proposed`, `approved`, `rejected`), timestamps, `decided_by`, `apply_result`                                                                                        |
| `changes`     | `proposal_id`, `kind`, `target`, `summary`, `applied_at`, `after_json`: one row for each approved proposal                                                                                                                                                                                                |

`PRAGMA user_version` holds the schema version (currently 1); a newer schema is refused rather than overwritten.

## Recording and privacy

- **Runs:** `Commits.committed` calls `ledger.runStarted` and `ledger.runEnded` when `pi.live` changes busy state. The
  job reads model, profile, token and cost delta from `pi.usage`, task kind from the tools used, and any run failure.
- **Tool calls:** the built-in `ledger` module hooks `ToolTask.afterTool`. Every error, block, interruption, and repair
  is recorded. A successful call after a failure of the same tool in the same session records `fix_for`; a later failure
  records `retry_of`. Hot-path writes go into an in-memory queue, flushed in batches on a timer or `flush()`, never
  blocking the tool or run. Write failures increment counters and are retried within bounds; they never throw into a
  session.
- **Repairs:** `tool-repair` reports when it changed arguments; the ledger stores the tool and call key, not the
  arguments.
- **Approvals:** `Approvals` reports each request and `answerApproval` reports the decision. Only the tool and decision
  are stored, not the call subject or reason.
- **Privacy:** errors are reduced to a bounded redacted signature (`privacy.ts`): tokens, keys, passwords, bearer
  values, URLs' query/user info, IDs, numbers, and absolute paths are removed or normalised. Lantern/private
  conversations keep no session id and store only `private:<sha256 prefix>` for a signature, so their error text never
  reaches the file. Tool output and prompt text are never stored.

## Bounds and health

Retention and row caps are in `DEFAULT_BOUNDS` (`types.ts`): 90 days, 5,000 runs, 20,000 tool events, 5,000 recalls,
2,000 proposals and changes, and an 8 MB file target. Pruning runs after writes, on demand, and on close; if the file is
past its byte bound, older rows are trimmed and the database is vacuumed.

`ledger.health()` (CLI `health`, route `GET /api/x/ledger/health`) reports the file size, row counts, pending proposals,
failed/dropped write counts, queue state, and brief process hygiene notes. It is not a replacement for server health.

## CLI, routes, and settings

```bash
hadal ledger summary --json
hadal ledger errors --json --limit 10
hadal ledger review --json            # deterministic proposals, stored pending
hadal ledger review --json --dry      # candidates only, nothing stored
hadal ledger weekly --json
hadal ledger health --json
# or: npm run ledger -- summary --json
```

The CLI reads `ledger.sqlite` directly (honours `HADAL_DIR` and `--data-dir` / `--file`) and needs no server or network.
All commands support `--json` with stable fields and `ok`.

Owner-only routes under `/api/x/ledger/` (signed in and `X-Pocket: 1`, owner by default):

| Method and path              | Purpose                                                                     |
| ---------------------------- | --------------------------------------------------------------------------- |
| `GET summary`, `GET errors`  | Query totals, rates, model/task breakdown, and repeated error groups        |
| `GET proposals`, `GET notes` | Pending/decided proposals, approved notes, and the change log               |
| `POST proposals/:id/approve` | Owner approval; applies a memory lesson or records a note                   |
| `POST proposals/:id/reject`  | Owner rejection; idempotent, and not offered for automatic re-proposal      |
| `POST review`                | Run the deterministic review; `{ "model": true }` also tries the gated pass |
| `POST model-review`          | Run the optional local-model review when enabled and idle                   |
| `GET weekly`                 | Current vs previous window and before/after per approved change             |
| `GET health`, `POST prune`   | Ledger self-check and manual pruning                                        |
| `GET hints?tool=&signature=` | Read the recall hint for a signature (records a query)                      |

Built-in module settings (`Extensions → Run ledger`):

- `hints` (off): append a short recall hint to failed tool results when the ledger has seen a fix for that signature.
- `nightlyReview` (off): once a day, run the deterministic review and store pending proposals.
- `modelReview` (off): with `nightlyReview`, also ask a local model when the engine is idle.
- `model` (`llama-swap/fast`): the local `provider/modelId` for that review.
- `retentionDays` (90): retention for runs, tool events, and recalls.

## Metabolism: propose, approve, apply

The deterministic review (`review.ts`) reads repeated error signatures, repaired calls, and failed runs from the last
14 days (at least two occurrences) and upserts proposals with stable fingerprints:

- repeated tool errors become a `memory_lesson` (and a `profile_note` when the profile is known);
- repeated failed runs become a `profile_note` for the profile;
- repeated repairs become a `skill_note` for the tool;
- repeated failed tasks become a `skill_note` for the task kind.

Proposals are always `proposed` and never applied automatically. The optional model-assisted pass (`modelReview`)
builds a prompt from the redacted evidence only, requires a local model (`Locality.known` is true), requires the
engine idle (no GPU lane activity, no busy conversations, and `GET /running` on the local endpoint returns an empty
list), and skips cleanly when any check fails or `/running` is unavailable. It never calls a cloud model and never
loads a model on its own in tests. Parsed proposals are bounded to four and stored pending.

**Approval boundary:** `POST proposals/:id/approve` requires the owner (and the service checks the owner role again).

- A `memory_lesson` is applied through `Memory.applyProposal`: an owner-approved, in-force lesson for everywhere, keyed
  `ledger:<proposal id>` so retries do not duplicate it.
- `profile_note` and `skill_note` approvals are recorded as approved notes and changes in the ledger only. They never
  edit `profiles/*.json`, skills, prompts, or permissions automatically.
- Rejection changes nothing; re-approving/rejecting is idempotent, and decided proposals are not flipped.

## Weekly metrics

`weekly()` compares the last 7 days with the 7 before:

- **successRate:** `done / total runs` (aborted counts as not done);
- **repeatErrorRate:** repeated tool-error events divided by all tool-error events in the window (a signature with
  count `n` contributes `n - 1` repeats);
- **recalls:** recorded hint/query hits;
- **approvals:** requested, allowed, and denied;
- **changes:** for each approved change, the same metrics for 7 days before and 7 days after its approval, with
  deltas for success rate, repeat-error rate, and recall hits.

## Tests

`test/ledger.test.ts` covers schema migration and idempotence, retention bounds, redaction and private hashing, queue
concurrency/retry/non-fatal failure, summary/error signatures/fixes/repairs/recalls, weekly before/after metrics,
deterministic and model-review gating, owner-only routes and the approval boundary, CLI `--json`, and health.
