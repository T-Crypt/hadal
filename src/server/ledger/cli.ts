/**
 * The run ledger's command line: `hadal ledger summary|errors|review|weekly|health [--json]`. Reads the data folder's
 * `ledger.sqlite` directly without starting a server or contacting a model. `review` runs the deterministic metabolism
 * review and stores pending proposals; approvals stay with the owner in the server or app.
 */
import { join } from "node:path";
import { resolveDataDir } from "../env.ts";
import { deterministicCandidates, runDeterministicReview } from "./review.ts";
import { LedgerStore } from "./store.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

const USAGE = `Usage: hadal ledger <command> [options]

Commands:
  summary              Totals, success and repeat-error rates, models, task kinds, proposals
  errors               Repeated error signatures, fixes, and recall hints
  review               Derive pending proposals from repeated ledger evidence (deterministic)
  weekly               This 7-day window against the one before, with before/after per approved change
  health               Ledger size, rows, pending proposals, failed writes, and queue state

Options:
  --json               Print stable JSON for automation
  --data-dir DIR       Data folder (default: HADAL_DIR, else ~/.hadal)
  --file PATH          Ledger file (default: <data-dir>/ledger.sqlite)
  --days N             Window in days (summary, errors, review, weekly; default 7 or 14)
  --limit N            Maximum error groups or proposals (default 20)
  --min-count N        review: minimum repeats for a proposal (default 2)
  --dry                review: print candidates without storing proposals
  -h, --help           Show this help

Approvals and the optional local-model review run in the server (/api/x/ledger/...) with the owner's sign-in.`;

function fail(message: string): never {
    process.stderr.write(`${message}\n`);
    process.exit(2);
}

function positive(value: string | undefined, flag: string): number {
    if (value === undefined) {
        fail(`${flag} needs a value.`);
    }

    const parsed = Number(value);

    if (!Number.isFinite(parsed) || parsed <= 0) {
        fail(`${flag} must be a positive number.`);
    }

    return parsed;
}

const args = process.argv.slice(2);
let command = "";
let dataDir = resolveDataDir();
let file: string | undefined;
let json = false;
let days: number | undefined;
let limit: number | undefined;
let minCount = 2;
let dry = false;

for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    if (arg === "-h" || arg === "--help") {
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
    }

    if (arg === "--json") {
        json = true;
        continue;
    }

    if (arg === "--dry") {
        dry = true;
        continue;
    }

    if (arg === "--data-dir") {
        const value = args[++index];

        if (value === undefined || value === "") {
            fail("--data-dir needs a folder.");
        }

        dataDir = value;
        continue;
    }

    if (arg === "--file") {
        const value = args[++index];

        if (value === undefined || value === "") {
            fail("--file needs a path.");
        }

        file = value;
        continue;
    }

    if (arg === "--days") {
        days = positive(args[++index], "--days");
        continue;
    }

    if (arg === "--limit") {
        limit = Math.floor(positive(args[++index], "--limit"));
        continue;
    }

    if (arg === "--min-count") {
        minCount = Math.floor(positive(args[++index], "--min-count"));
        continue;
    }

    if (arg.startsWith("-")) {
        fail(`Unknown option ${arg}.\n\n${USAGE}`);
    }

    if (command === "") {
        command = arg;
        continue;
    }

    fail(`Unexpected argument ${arg}.\n\n${USAGE}`);
}

if (command === "") {
    fail(USAGE);
}

if (!["summary", "errors", "review", "weekly", "health"].includes(command)) {
    fail(`Unknown ledger command ${command}.\n\n${USAGE}`);
}

const ledgerFile = file ?? join(dataDir, "ledger.sqlite");
let store: LedgerStore;

try {
    store = new LedgerStore(ledgerFile);
} catch (error) {
    process.stderr.write(
        `Could not open ${ledgerFile}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
}

const now = Date.now();
const windowDays = days ?? (command === "review" ? 14 : 7);
const since = now - windowDays * DAY_MS;

try {
    if (command === "summary") {
        const summary = { ok: true, ...store.summary({ now, since }) };

        if (json) {
            process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
        } else {
            const { runs, errors, proposals, recalls, rows } = summary;

            process.stdout.write(
                [
                    `Ledger: ${rows.runs} runs, ${rows.toolEvents} tool events, ${rows.recalls} recalls, ${rows.proposals} proposals`,
                    `Success rate: ${(runs.successRate * 100).toFixed(1)}% (${String(runs.done)} done, ${String(runs.failed)} failed, ${String(runs.aborted)} aborted)`,
                    `Repeat-error rate: ${(errors.repeatErrorRate * 100).toFixed(1)}% (${String(errors.repeatedErrors)} of ${String(errors.toolErrors)} tool errors)`,
                    `Cost: $${runs.cost.toFixed(4)}; recalls: ${String(recalls.hits)}/${String(recalls.total)}`,
                    `Proposals: ${String(proposals.proposed)} proposed, ${String(proposals.approved)} approved, ${String(proposals.rejected)} rejected`,
                ].join("\n") + "\n",
            );
        }
    } else if (command === "errors") {
        const errors = {
            ok: true,
            schemaVersion: store.schemaVersion(),
            errors: store.errorGroups({
                since,
                ...(limit === undefined ? {} : { limit }),
            }),
        };

        if (json) {
            process.stdout.write(`${JSON.stringify(errors, null, 2)}\n`);
        } else if (errors.errors.length === 0) {
            process.stdout.write("No repeated errors in this window.\n");
        } else {
            for (const group of errors.errors) {
                const subject =
                    group.source === "run"
                        ? `${group.model ?? "unknown"}/${group.profile ?? "default"}`
                        : (group.tool ?? "unknown");

                process.stdout.write(
                    `${String(group.count)}× ${subject} [${group.kind ?? "unknown"}] ${group.signature}\n` +
                        `  fixes: ${String(group.fixes)}, retries: ${String(group.retries)}; ${group.hint}\n`,
                );
            }
        }
    } else if (command === "review") {
        if (dry) {
            const candidates = deterministicCandidates(store, {
                now,
                minCount,
                windowDays,
            });

            if (json) {
                process.stdout.write(
                    `${JSON.stringify({ ok: true, schemaVersion: store.schemaVersion(), dry: true, candidates }, null, 2)}\n`,
                );
            } else {
                process.stdout.write(
                    candidates.length === 0
                        ? "No repeated evidence to propose from.\n"
                        : candidates
                              .map(
                                  (item) =>
                                      `[${item.kind}] ${item.title}${item.target === null ? "" : ` (${item.target})`}: ${item.body}`,
                              )
                              .join("\n") + "\n",
                );
            }
        } else {
            const reviewed = runDeterministicReview(store, { now, minCount, windowDays });
            const output = {
                ok: true,
                schemaVersion: store.schemaVersion(),
                ...reviewed,
            };

            if (json) {
                process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
            } else {
                process.stdout.write(
                    `Review: ${String(reviewed.created)} new, ${String(reviewed.updated)} updated, ${String(reviewed.unchanged)} unchanged; ${String(reviewed.pending.length)} pending.\n`,
                );

                for (const proposal of reviewed.pending) {
                    process.stdout.write(
                        `  ${proposal.id} [${proposal.kind}] ${proposal.title}: ${proposal.body}\n`,
                    );
                }
            }
        }
    } else if (command === "weekly") {
        const report = {
            ok: true,
            schemaVersion: store.schemaVersion(),
            ...store.weekly(now, windowDays),
        };

        if (json) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
            const { current, previous, delta, changes } = report;

            process.stdout.write(
                [
                    `Window: last ${String(windowDays)} days vs previous ${String(windowDays)} days`,
                    `Success rate: ${(current.runs.successRate * 100).toFixed(1)}% (before ${(previous.runs.successRate * 100).toFixed(1)}%, delta ${(delta.successRate * 100).toFixed(1)} points)`,
                    `Repeat-error rate: ${(current.errors.repeatErrorRate * 100).toFixed(1)}% (before ${(previous.errors.repeatErrorRate * 100).toFixed(1)}%)`,
                    `Recalls: ${String(current.recalls.hits)} hits of ${String(current.recalls.total)} (before ${String(previous.recalls.hits)})`,
                    `Approved changes: ${String(changes.length)}`,
                ].join("\n") + "\n",
            );
        }
    } else if (command === "health") {
        const counts = store.counts();
        const bytes = store.bytes();
        const pending = store.proposals("proposed").length;
        const bounds = store.bounds;
        const notes = [
            `Retention keeps ${String(bounds.retentionDays)} days, at most ${String(bounds.maxRuns)} runs and ${String(bounds.maxToolEvents)} tool events.`,
        ];

        if (bytes > bounds.maxBytes * 0.8) {
            notes.push(`Ledger file is near its ${String(bounds.maxBytes)} byte bound.`);
        }

        if (pending > 0) {
            notes.push(
                `${String(pending)} proposal${pending === 1 ? "" : "s"} wait${pending === 1 ? "s" : ""} for the owner.`,
            );
        } else {
            notes.push("No proposals are pending.");
        }

        const resources = process.getActiveResourcesInfo?.().length ?? 0;

        if (resources > 128) {
            notes.push(`Process has ${String(resources)} active resources.`);
        }

        const lookup = {
            ok: true,
            open: true,
            schemaVersion: store.schemaVersion(),
            file: ledgerFile,
            bytes,
            bounds,
            rows: counts,
            pendingProposals: pending,
            failedWrites: 0,
            droppedWrites: 0,
            queue: { pending: 0, attempts: 0, lastFlushAt: null, lastError: null },
            process: {
                pid: process.pid,
                node: process.version,
                uptimeSeconds: Math.round(process.uptime()),
                rssBytes: process.memoryUsage().rss,
                activeResources: resources,
            },
            notes,
        };

        if (json) {
            process.stdout.write(`${JSON.stringify(lookup, null, 2)}\n`);
        } else {
            process.stdout.write(
                [
                    `Ledger ${lookup.file}: ${String(lookup.bytes)} bytes, schema ${String(lookup.schemaVersion)}`,
                    `Rows: ${String(counts.runs)} runs, ${String(counts.toolEvents)} tool events, ${String(counts.recalls)} recalls, ${String(counts.proposals)} proposals, ${String(counts.changes)} changes`,
                    ...lookup.notes,
                ].join("\n") + "\n",
            );
        }
    }
} catch (error) {
    process.stderr.write(
        `Ledger command failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    store.close();
    process.exit(1);
}

store.close();
