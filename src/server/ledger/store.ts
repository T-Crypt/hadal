/**
 * SQLite storage and queries for the run ledger (`ledger.sqlite`). Writes arrive in batches from `Ledger`'s queue so
 * hooks never block on the disk; reads are synchronous, small, and bounded. Every query returns plain JSON values.
 */
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateLedger, schemaVersion } from "./schema.ts";
import {
    DEFAULT_BOUNDS,
    type LedgerBounds,
    type LedgerChangeView,
    type LedgerEvent,
    type LedgerMetrics,
    type LedgerRecallInput,
    type LedgerRunInput,
    type LedgerToolInput,
    type ProposalKind,
    type ProposalStatus,
    type ProposalView,
} from "./types.ts";
import { errorSignature } from "./privacy.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

type SqlValue = string | number | null;

function num(value: unknown): number {
    return typeof value === "number" ? value : Number(value ?? 0);
}

function text(value: unknown): string | null {
    return typeof value === "string"
        ? value
        : value === null || value === undefined
          ? null
          : String(value);
}

function jsonObject(value: unknown): Record<string, unknown> {
    if (typeof value !== "string") {
        return {};
    }

    try {
        const parsed: unknown = JSON.parse(value);

        return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : {};
    } catch {
        return {};
    }
}

function jsonObjectOrNull(value: unknown): Record<string, unknown> | null {
    return value === null || value === undefined ? null : jsonObject(value);
}

type ProposalRow = {
    id: string;
    fingerprint: string;
    kind: string;
    target: string | null;
    title: string;
    body: string;
    evidence: string;
    status: string;
    created_at: number;
    updated_at: number;
    decided_at: number | null;
    decided_by: string | null;
    applied_at: number | null;
    apply_result: string | null;
};

function proposalOf(row: ProposalRow): ProposalView {
    return {
        id: row.id,
        fingerprint: row.fingerprint,
        kind: row.kind as ProposalKind,
        target: row.target,
        title: row.title,
        body: row.body,
        evidence: jsonObject(row.evidence),
        status: row.status as ProposalStatus,
        createdAt: num(row.created_at),
        updatedAt: num(row.updated_at),
        decidedAt: row.decided_at === null ? null : num(row.decided_at),
        decidedBy: row.decided_by,
        appliedAt: row.applied_at === null ? null : num(row.applied_at),
        applyResult: jsonObjectOrNull(row.apply_result),
    };
}

export type LedgerErrorGroup = {
    source: "tool" | "run";
    tool: string | null;
    model: string | null;
    profile: string | null;
    signature: string;
    kind: string | null;
    count: number;
    sessions: number;
    firstAt: number;
    lastAt: number;
    retries: number;
    fixes: number;
    hint: string;
};

export type LedgerSummary = {
    schemaVersion: number;
    rows: { runs: number; toolEvents: number; recalls: number; proposals: number; changes: number };
    range: { since: number | null; to: number };
    runs: {
        total: number;
        done: number;
        failed: number;
        aborted: number;
        successRate: number;
        cost: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
    };
    errors: {
        toolErrors: number;
        repeatedErrors: number;
        repeatErrorRate: number;
        failedRuns: number;
        top: LedgerErrorGroup[];
    };
    byModel: {
        model: string;
        profile: string;
        runs: number;
        done: number;
        failed: number;
        aborted: number;
        cost: number;
    }[];
    byTaskKind: { taskKind: string; runs: number; done: number; failed: number; cost: number }[];
    proposals: { proposed: number; approved: number; rejected: number };
    recalls: { total: number; hits: number };
    approvals: { requested: number; allowed: number; denied: number };
};

export type LedgerWeeklyReport = {
    windowDays: number;
    now: number;
    current: LedgerMetrics;
    previous: LedgerMetrics;
    delta: { successRate: number; repeatErrorRate: number; recallHits: number };
    changes: LedgerChangeView[];
};

/** SQLite ledger, migrations, and queries. One writer connection per process; WAL makes concurrent readers safe. */
export class LedgerStore {
    readonly file: string;
    readonly #db: DatabaseSync;
    #bounds: LedgerBounds;

    constructor(file: string, options: { bounds?: Partial<LedgerBounds> } = {}) {
        this.file = file;
        this.#bounds = { ...DEFAULT_BOUNDS, ...options.bounds };

        if (file !== ":memory:") {
            mkdirSync(dirname(file), { recursive: true });
        }

        this.#db = new DatabaseSync(file);

        try {
            this.#db.exec("PRAGMA busy_timeout = 5000");
            this.#db.exec("PRAGMA journal_mode = WAL");
            this.#db.exec("PRAGMA synchronous = NORMAL");
            migrateLedger(this.#db);
        } catch (error) {
            this.#db.close();

            throw error;
        }
    }

    get bounds(): LedgerBounds {
        return { ...this.#bounds };
    }

    setBounds(partial: Partial<LedgerBounds>): void {
        this.#bounds = { ...this.#bounds, ...partial };
    }

    close(): void {
        this.#db.close();
    }

    // ─── Writes ────────────────────────────────────────────────────────────

    /** Apply a batch of queued rows in one transaction. Returns how many rows were attempted. */
    applyBatch(events: readonly LedgerEvent[]): number {
        if (events.length === 0) {
            return 0;
        }

        this.#db.exec("BEGIN IMMEDIATE");

        try {
            for (const event of events) {
                if (event.type === "run") {
                    this.#insertRun(event.row);
                } else if (event.type === "tool") {
                    this.#insertTool(event.row);
                } else {
                    this.#insertRecall(event.row);
                }
            }

            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // SQLite already rolled the transaction back.
            }

            throw error;
        }

        return events.length;
    }

    #insertRun(row: LedgerRunInput): void {
        this.#db
            .prepare(
                `INSERT OR IGNORE INTO runs (
                    run_id, session_id, audience, model, provider, profile, task_kind, outcome,
                    started_at, ended_at, duration_ms, input_tokens, output_tokens,
                    cache_read_tokens, cache_write_tokens, cost, error_signature, error_kind,
                    approval_needed, approval_decision
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                row.runId,
                row.sessionId,
                row.audience,
                row.model,
                row.provider,
                row.profile,
                row.taskKind,
                row.outcome,
                row.startedAt,
                row.endedAt,
                row.durationMs,
                row.inputTokens,
                row.outputTokens,
                row.cacheReadTokens,
                row.cacheWriteTokens,
                row.cost,
                row.errorSignature,
                row.errorKind,
                row.approvalNeeded ? 1 : 0,
                row.approvalDecision,
            );
    }

    #insertTool(row: LedgerToolInput): void {
        this.#db
            .prepare(
                `INSERT INTO tool_events (
                    event_key, run_id, session_id, audience, tool, outcome, error_signature, error_kind,
                    repaired, retry_of, fix_for, approval_id, approval_needed, approval_decision, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(event_key) DO UPDATE SET
                    approval_needed = MAX(tool_events.approval_needed, excluded.approval_needed),
                    approval_decision = COALESCE(excluded.approval_decision, tool_events.approval_decision),
                    error_signature = COALESCE(tool_events.error_signature, excluded.error_signature),
                    error_kind = COALESCE(tool_events.error_kind, excluded.error_kind),
                    repaired = MAX(tool_events.repaired, excluded.repaired),
                    retry_of = COALESCE(tool_events.retry_of, excluded.retry_of),
                    fix_for = COALESCE(tool_events.fix_for, excluded.fix_for),
                    created_at = MIN(tool_events.created_at, excluded.created_at)`,
            )
            .run(
                row.eventKey,
                row.runId,
                row.sessionId,
                row.audience,
                row.tool,
                row.outcome,
                row.errorSignature,
                row.errorKind,
                row.repaired ? 1 : 0,
                row.retryOf,
                row.fixFor,
                row.approvalId,
                row.approvalNeeded ? 1 : 0,
                row.approvalDecision,
                row.createdAt,
            );
    }

    #insertRecall(row: LedgerRecallInput): void {
        this.#db
            .prepare(
                `INSERT OR IGNORE INTO recalls (
                    event_key, session_id, audience, signature, tool, hit, source, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
                row.eventKey,
                row.sessionId,
                row.audience,
                row.signature,
                row.tool,
                row.hit ? 1 : 0,
                row.source,
                row.createdAt,
            );
    }

    // ─── Bounds ────────────────────────────────────────────────────────────

    /** Delete rows past retention or row caps; trim harder and vacuum if the file is past its byte cap. */
    prune(now: number, partial: Partial<LedgerBounds> = {}): { deleted: number; bytes: number } {
        const bounds = { ...this.#bounds, ...partial };
        const cutoff = now - bounds.retentionDays * DAY_MS;
        let deleted = 0;

        this.#db.exec("BEGIN IMMEDIATE");

        try {
            deleted += Number(
                this.#db.prepare("DELETE FROM runs WHERE ended_at < ?").run(cutoff).changes,
            );
            deleted += Number(
                this.#db.prepare("DELETE FROM tool_events WHERE created_at < ?").run(cutoff)
                    .changes,
            );
            deleted += Number(
                this.#db.prepare("DELETE FROM recalls WHERE created_at < ?").run(cutoff).changes,
            );
            deleted += this.#cap("runs", "ended_at DESC, id DESC", bounds.maxRuns);
            deleted += this.#cap("tool_events", "created_at DESC, id DESC", bounds.maxToolEvents);
            deleted += this.#cap("recalls", "created_at DESC, id DESC", bounds.maxRecalls);
            deleted += Number(
                this.#db
                    .prepare(
                        `DELETE FROM proposals
                         WHERE status != 'proposed'
                           AND id NOT IN (
                               SELECT id FROM proposals WHERE status != 'proposed'
                               ORDER BY updated_at DESC, id DESC LIMIT ?
                           )`,
                    )
                    .run(bounds.maxProposals).changes,
            );
            deleted += this.#cap("changes", "applied_at DESC, id DESC", bounds.maxProposals);
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Already closed by SQLite.
            }

            throw error;
        }

        let bytes = this.bytes();

        if (bytes > bounds.maxBytes) {
            deleted += this.#trimHalf();

            try {
                this.#db.exec("VACUUM");
                this.#db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
            } catch {
                // Vacuum is opportunistic; the row caps still bound the ledger.
            }

            bytes = this.bytes();
        }

        return { deleted, bytes };
    }

    #cap(table: string, order: string, limit: number): number {
        const result = this.#db
            .prepare(
                `DELETE FROM ${table}
                 WHERE id NOT IN (SELECT id FROM ${table} ORDER BY ${order} LIMIT ?)`,
            )
            .run(limit);

        return Number(result.changes);
    }

    #trimHalf(): number {
        let deleted = 0;

        this.#db.exec("BEGIN IMMEDIATE");

        try {
            for (const [table, order] of [
                ["runs", "ended_at ASC, id ASC"],
                ["tool_events", "created_at ASC, id ASC"],
                ["recalls", "created_at ASC, id ASC"],
            ] as const) {
                const count = num(
                    (this.#db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number })
                        ?.c,
                );
                const half = Math.max(1, Math.floor(count / 2));

                if (count > 0) {
                    deleted += Number(
                        this.#db
                            .prepare(
                                `DELETE FROM ${table} WHERE id IN (
                                    SELECT id FROM ${table} ORDER BY ${order} LIMIT ?
                                )`,
                            )
                            .run(half).changes,
                    );
                }
            }

            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Already closed by SQLite.
            }

            throw error;
        }

        return deleted;
    }

    bytes(): number {
        if (this.file === ":memory:") {
            return 0;
        }

        let total = 0;

        for (const suffix of ["", "-wal"]) {
            const path = this.file + suffix;

            if (existsSync(path)) {
                try {
                    total += statSync(path).size;
                } catch {
                    // A file removed between the check and stat counts as absent.
                }
            }
        }

        return total;
    }

    // ─── Queries ───────────────────────────────────────────────────────────

    schemaVersion(): number {
        return schemaVersion(this.#db);
    }

    counts(): LedgerSummary["rows"] {
        const count = (table: string) =>
            num(
                (this.#db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c?: number })?.c,
            );

        return {
            runs: count("runs"),
            toolEvents: count("tool_events"),
            recalls: count("recalls"),
            proposals: count("proposals"),
            changes: count("changes"),
        };
    }

    summary(options: { since?: number; now?: number; top?: number } = {}): LedgerSummary {
        const to = options.now ?? Date.now();
        const since = options.since ?? null;
        const where = since === null ? "" : " WHERE ended_at >= ?";
        const args: SqlValue[] = since === null ? [] : [since];
        const runRow = this.#db
            .prepare(
                `SELECT COUNT(*) AS total,
                        SUM(CASE WHEN outcome = 'done' THEN 1 ELSE 0 END) AS done,
                        SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
                        SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END) AS aborted,
                        COALESCE(SUM(cost), 0) AS cost,
                        COALESCE(SUM(input_tokens), 0) AS input_tokens,
                        COALESCE(SUM(output_tokens), 0) AS output_tokens,
                        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
                 FROM runs${where}`,
            )
            .get(...args) as Record<string, unknown>;
        const total = num(runRow.total);
        const done = num(runRow.done);
        const toolWhere =
            since === null
                ? "WHERE outcome IN ('error', 'blocked') AND error_signature IS NOT NULL"
                : "WHERE outcome IN ('error', 'blocked') AND error_signature IS NOT NULL AND created_at >= ?";
        const toolArgs: SqlValue[] = since === null ? [] : [since];
        const repeat = this.#db
            .prepare(
                `SELECT COALESCE(SUM(CASE WHEN c > 1 THEN c - 1 ELSE 0 END), 0) AS repeated,
                        COALESCE(SUM(c), 0) AS total
                 FROM (
                     SELECT COUNT(*) AS c FROM tool_events ${toolWhere}
                     GROUP BY tool, error_signature
                 )`,
            )
            .get(...toolArgs) as Record<string, unknown>;
        const toolErrors = num(repeat.total);
        const repeatedErrors = num(repeat.repeated);
        const modelRows = this.#db
            .prepare(
                `SELECT COALESCE(model, 'unknown') AS model,
                        COALESCE(profile, 'default') AS profile,
                        COUNT(*) AS runs,
                        SUM(CASE WHEN outcome = 'done' THEN 1 ELSE 0 END) AS done,
                        SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
                        SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END) AS aborted,
                        COALESCE(SUM(cost), 0) AS cost
                 FROM runs${where}
                 GROUP BY model, profile
                 ORDER BY runs DESC, model ASC, profile ASC`,
            )
            .all(...args) as Record<string, unknown>[];
        const kindRows = this.#db
            .prepare(
                `SELECT task_kind AS taskKind,
                        COUNT(*) AS runs,
                        SUM(CASE WHEN outcome = 'done' THEN 1 ELSE 0 END) AS done,
                        SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
                        COALESCE(SUM(cost), 0) AS cost
                 FROM runs${where}
                 GROUP BY task_kind
                 ORDER BY runs DESC, task_kind ASC`,
            )
            .all(...args) as Record<string, unknown>[];
        const proposalCount = (status: ProposalStatus) =>
            num(
                (
                    this.#db
                        .prepare("SELECT COUNT(*) AS c FROM proposals WHERE status = ?")
                        .get(status) as { c?: number }
                )?.c,
            );
        const recallWhere = since === null ? "" : " WHERE created_at >= ?";
        const recall = this.#db
            .prepare(
                `SELECT COUNT(*) AS total,
                        COALESCE(SUM(CASE WHEN hit = 1 THEN 1 ELSE 0 END), 0) AS hits
                 FROM recalls${recallWhere}`,
            )
            .get(...(since === null ? [] : [since])) as Record<string, unknown>;
        const approvalWhere =
            since === null
                ? "WHERE outcome = 'approval'"
                : "WHERE outcome = 'approval' AND created_at >= ?";
        const approval = this.#db
            .prepare(
                `SELECT COUNT(*) AS requested,
                        COALESCE(SUM(CASE WHEN approval_decision = 'allow' THEN 1 ELSE 0 END), 0) AS allowed,
                        COALESCE(SUM(CASE WHEN approval_decision = 'deny' THEN 1 ELSE 0 END), 0) AS denied
                 FROM tool_events ${approvalWhere}`,
            )
            .get(...toolArgs) as Record<string, unknown>;

        return {
            schemaVersion: this.schemaVersion(),
            rows: this.counts(),
            range: { since, to },
            runs: {
                total,
                done,
                failed: num(runRow.failed),
                aborted: num(runRow.aborted),
                successRate: total > 0 ? done / total : 0,
                cost: num(runRow.cost),
                inputTokens: num(runRow.input_tokens),
                outputTokens: num(runRow.output_tokens),
                cacheReadTokens: num(runRow.cache_read_tokens),
                cacheWriteTokens: num(runRow.cache_write_tokens),
            },
            errors: {
                toolErrors,
                repeatedErrors,
                repeatErrorRate: toolErrors > 0 ? repeatedErrors / toolErrors : 0,
                failedRuns: num(
                    (
                        this.#db
                            .prepare(
                                since === null
                                    ? "SELECT COUNT(*) AS c FROM runs WHERE outcome = 'failed'"
                                    : "SELECT COUNT(*) AS c FROM runs WHERE outcome = 'failed' AND ended_at >= ?",
                            )
                            .get(...args) as { c?: number }
                    )?.c,
                ),
                top: this.errorGroups({ since: since ?? undefined, limit: options.top ?? 5 }),
            },
            byModel: modelRows.map((row) => ({
                model: String(row.model),
                profile: String(row.profile),
                runs: num(row.runs),
                done: num(row.done),
                failed: num(row.failed),
                aborted: num(row.aborted),
                cost: num(row.cost),
            })),
            byTaskKind: kindRows.map((row) => ({
                taskKind: String(row.taskKind),
                runs: num(row.runs),
                done: num(row.done),
                failed: num(row.failed),
                cost: num(row.cost),
            })),
            proposals: {
                proposed: proposalCount("proposed"),
                approved: proposalCount("approved"),
                rejected: proposalCount("rejected"),
            },
            recalls: { total: num(recall.total), hits: num(recall.hits) },
            approvals: {
                requested: num(approval.requested),
                allowed: num(approval.allowed),
                denied: num(approval.denied),
            },
        };
    }

    /** Repeated error signatures across tool events and failed runs, with fixes and a short recall hint. */
    errorGroups(options: { since?: number; limit?: number } = {}): LedgerErrorGroup[] {
        const since = options.since;
        const limit = options.limit ?? 20;
        const toolWhere =
            since === undefined
                ? "WHERE outcome IN ('error', 'blocked') AND error_signature IS NOT NULL"
                : "WHERE outcome IN ('error', 'blocked') AND error_signature IS NOT NULL AND created_at >= ?";
        const toolArgs: SqlValue[] = since === undefined ? [] : [since];
        const tools = this.#db
            .prepare(
                `SELECT tool, error_signature AS signature, error_kind AS kind,
                        COUNT(*) AS count,
                        COUNT(DISTINCT COALESCE(session_id, 0)) AS sessions,
                        MIN(created_at) AS first_at,
                        MAX(created_at) AS last_at,
                        SUM(CASE WHEN retry_of IS NOT NULL THEN 1 ELSE 0 END) AS retries
                 FROM tool_events ${toolWhere}
                 GROUP BY tool, error_signature, error_kind`,
            )
            .all(...toolArgs) as Record<string, unknown>[];
        const fixWhere =
            since === undefined
                ? "WHERE s.outcome = 'ok'"
                : "WHERE s.outcome = 'ok' AND s.created_at >= ?";
        const fixArgs: SqlValue[] = since === undefined ? [] : [since];
        const fixes = this.#db
            .prepare(
                `SELECT e.tool AS tool, e.error_signature AS signature, COUNT(*) AS fixes
                 FROM tool_events s
                 JOIN tool_events e ON s.fix_for = e.event_key
                 ${fixWhere}
                 GROUP BY e.tool, e.error_signature`,
            )
            .all(...fixArgs) as Record<string, unknown>[];
        const fixMap = new Map<string, number>();

        for (const row of fixes) {
            fixMap.set(`${String(row.tool)}\u0000${String(row.signature)}`, num(row.fixes));
        }

        const runWhere =
            since === undefined
                ? "WHERE outcome = 'failed' AND error_signature IS NOT NULL"
                : "WHERE outcome = 'failed' AND error_signature IS NOT NULL AND ended_at >= ?";
        const runs = this.#db
            .prepare(
                `SELECT COALESCE(model, 'unknown') AS model,
                        COALESCE(profile, 'default') AS profile,
                        error_signature AS signature, error_kind AS kind,
                        COUNT(*) AS count,
                        COUNT(DISTINCT COALESCE(session_id, 0)) AS sessions,
                        MIN(ended_at) AS first_at,
                        MAX(ended_at) AS last_at
                 FROM runs ${runWhere}
                 GROUP BY model, profile, error_signature, error_kind`,
            )
            .all(...toolArgs) as Record<string, unknown>[];
        const groups: LedgerErrorGroup[] = [];

        for (const row of tools) {
            const tool = String(row.tool);
            const signature = String(row.signature);
            const fixCount = fixMap.get(`${tool}\u0000${signature}`) ?? 0;
            const count = num(row.count);
            const kind = text(row.kind);
            const hint =
                fixCount > 0
                    ? `Ledger: ${tool} failed this way before and a later retry succeeded. Check the failure, then retry with corrected input.`
                    : `Ledger: ${tool} failed this way ${String(count)} time${count === 1 ? "" : "s"}. Check arguments and preconditions before retrying.`;

            groups.push({
                source: "tool",
                tool,
                model: null,
                profile: null,
                signature,
                kind,
                count,
                sessions: num(row.sessions),
                firstAt: num(row.first_at),
                lastAt: num(row.last_at),
                retries: num(row.retries),
                fixes: fixCount,
                hint,
            });
        }

        for (const row of runs) {
            const model = String(row.model);
            const count = num(row.count);

            groups.push({
                source: "run",
                tool: null,
                model,
                profile: String(row.profile),
                signature: String(row.signature),
                kind: text(row.kind),
                count,
                sessions: num(row.sessions),
                firstAt: num(row.first_at),
                lastAt: num(row.last_at),
                retries: 0,
                fixes: 0,
                hint: `Ledger: runs on ${model} failed this way ${String(count)} time${count === 1 ? "" : "s"}. Check the model, context, and connection before retrying.`,
            });
        }

        groups.sort(
            (a, b) =>
                b.count - a.count ||
                b.fixes - a.fixes ||
                b.lastAt - a.lastAt ||
                a.signature.localeCompare(b.signature) ||
                String(a.tool ?? a.model).localeCompare(String(b.tool ?? b.model)),
        );

        return groups.slice(0, Math.max(0, limit));
    }

    /** Repaired tool calls grouped by tool, for deterministic skill notes. */
    repairGroups(since?: number): { tool: string; count: number; lastAt: number }[] {
        const where =
            since === undefined
                ? "WHERE outcome = 'repaired'"
                : "WHERE outcome = 'repaired' AND created_at >= ?";
        const rows = this.#db
            .prepare(
                `SELECT tool, COUNT(*) AS count, MAX(created_at) AS last_at
                 FROM tool_events ${where}
                 GROUP BY tool ORDER BY count DESC, tool ASC`,
            )
            .all(...(since === undefined ? [] : [since])) as Record<string, unknown>[];

        return rows.map((row) => ({
            tool: String(row.tool),
            count: num(row.count),
            lastAt: num(row.last_at),
        }));
    }

    /** Failed runs grouped by task kind, for deterministic skill notes. */
    failedRunGroupsByTask(since?: number): {
        taskKind: string;
        signature: string;
        kind: string | null;
        count: number;
        lastAt: number;
    }[] {
        const where =
            since === undefined
                ? "WHERE outcome = 'failed' AND error_signature IS NOT NULL"
                : "WHERE outcome = 'failed' AND error_signature IS NOT NULL AND ended_at >= ?";
        const rows = this.#db
            .prepare(
                `SELECT task_kind AS task_kind, error_signature AS signature,
                        error_kind AS kind, COUNT(*) AS count, MAX(ended_at) AS last_at
                 FROM runs ${where}
                 GROUP BY task_kind, error_signature, error_kind`,
            )
            .all(...(since === undefined ? [] : [since])) as Record<string, unknown>[];

        return rows.map((row) => ({
            taskKind: String(row.task_kind),
            signature: String(row.signature),
            kind: text(row.kind),
            count: num(row.count),
            lastAt: num(row.last_at),
        }));
    }

    /** The profile that most often saw a tool error signature, when a run recorded it. */
    profileForToolError(tool: string, signature: string): string | undefined {
        const row = this.#db
            .prepare(
                `SELECT r.profile AS profile, COUNT(*) AS count
                 FROM tool_events t
                 JOIN runs r ON t.run_id = r.run_id
                 WHERE t.tool = ? AND t.error_signature = ?
                   AND t.outcome IN ('error', 'blocked') AND r.profile IS NOT NULL
                 GROUP BY r.profile ORDER BY count DESC, r.profile ASC LIMIT 1`,
            )
            .get(tool, signature) as { profile?: string } | undefined;

        return row?.profile === undefined ? undefined : String(row.profile);
    }

    /** Number of successful tool calls that fixed a failure with this tool and signature. */
    fixesFor(tool: string, signature: string): number {
        const row = this.#db
            .prepare(
                `SELECT COUNT(*) AS fixes
                 FROM tool_events s
                 JOIN tool_events e ON s.fix_for = e.event_key
                 WHERE s.outcome = 'ok' AND e.tool = ? AND e.error_signature = ?`,
            )
            .get(tool, signature) as { fixes?: number } | undefined;

        return num(row?.fixes);
    }

    /** The newest failure for one session and tool, for retry links across restarts. */
    latestFailureFor(
        sessionId: number,
        tool: string,
    ): { eventKey: string; signature: string } | undefined {
        const row = this.#db
            .prepare(
                `SELECT event_key, error_signature
                 FROM tool_events
                 WHERE session_id = ? AND tool = ? AND outcome IN ('error', 'blocked')
                 ORDER BY created_at DESC, id DESC LIMIT 1`,
            )
            .get(sessionId, tool) as Record<string, unknown> | undefined;

        if (row === undefined) {
            return undefined;
        }

        return { eventKey: String(row.event_key), signature: String(row.error_signature ?? "") };
    }

    // ─── Proposals and changes ─────────────────────────────────────────────

    proposal(id: string): ProposalView | undefined {
        const row = this.#db.prepare("SELECT * FROM proposals WHERE id = ?").get(id) as
            ProposalRow | undefined;

        return row === undefined ? undefined : proposalOf(row);
    }

    proposalByFingerprint(fingerprint: string): ProposalView | undefined {
        const row = this.#db
            .prepare("SELECT * FROM proposals WHERE fingerprint = ?")
            .get(fingerprint) as ProposalRow | undefined;

        return row === undefined ? undefined : proposalOf(row);
    }

    proposals(status?: ProposalStatus): ProposalView[] {
        const rows = (
            status === undefined
                ? this.#db
                      .prepare(
                          `SELECT * FROM proposals
                           ORDER BY CASE status WHEN 'proposed' THEN 0 ELSE 1 END, updated_at DESC, id ASC`,
                      )
                      .all()
                : this.#db
                      .prepare(
                          "SELECT * FROM proposals WHERE status = ? ORDER BY updated_at DESC, id ASC",
                      )
                      .all(status)
        ) as ProposalRow[];

        return rows.map(proposalOf);
    }

    /** Insert a new proposal, or refresh a pending one's evidence and body; decided proposals never change. */
    upsertProposal(input: {
        id: string;
        fingerprint: string;
        kind: ProposalKind;
        target: string | null;
        title: string;
        body: string;
        evidence: Record<string, unknown>;
        now: number;
    }): { proposal: ProposalView; created: boolean; updated: boolean } {
        const existing = this.proposalByFingerprint(input.fingerprint);

        if (existing !== undefined) {
            if (existing.status !== "proposed") {
                return { proposal: existing, created: false, updated: false };
            }

            const evidence = JSON.stringify(input.evidence);
            const currentEvidence = JSON.stringify(existing.evidence);
            const changed =
                existing.title !== input.title ||
                existing.body !== input.body ||
                existing.target !== input.target ||
                currentEvidence !== evidence;

            if (!changed) {
                return { proposal: existing, created: false, updated: false };
            }

            this.#db
                .prepare(
                    `UPDATE proposals
                     SET kind = ?, target = ?, title = ?, body = ?, evidence = ?, updated_at = ?
                     WHERE id = ? AND status = 'proposed'`,
                )
                .run(
                    input.kind,
                    input.target,
                    input.title,
                    input.body,
                    evidence,
                    input.now,
                    existing.id,
                );

            return {
                proposal: this.proposal(existing.id)!,
                created: false,
                updated: true,
            };
        }

        this.#db
            .prepare(
                `INSERT INTO proposals (
                    id, fingerprint, kind, target, title, body, evidence, status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
            )
            .run(
                input.id,
                input.fingerprint,
                input.kind,
                input.target,
                input.title,
                input.body,
                JSON.stringify(input.evidence),
                input.now,
                input.now,
            );

        return { proposal: this.proposal(input.id)!, created: true, updated: false };
    }

    approveProposal(
        id: string,
        by: string,
        now: number,
        applyResult: Record<string, unknown>,
    ): ProposalView {
        this.#db.exec("BEGIN IMMEDIATE");

        try {
            const current = this.proposal(id);

            if (current === undefined) {
                throw new Error(`No ledger proposal ${id}.`);
            }

            if (current.status === "rejected") {
                throw new Error(`Ledger proposal ${id} was already rejected.`);
            }

            if (current.status === "approved") {
                this.#db.exec("COMMIT");

                return current;
            }

            const result = JSON.stringify(applyResult);

            this.#db
                .prepare(
                    `UPDATE proposals
                     SET status = 'approved', decided_at = ?, decided_by = ?, applied_at = ?,
                         apply_result = ?, updated_at = ?
                     WHERE id = ? AND status = 'proposed'`,
                )
                .run(now, by, now, result, now, id);
            this.#db
                .prepare(
                    `INSERT INTO changes (proposal_id, kind, target, summary, applied_at, after_json)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                )
                .run(
                    id,
                    current.kind,
                    current.target,
                    `${current.kind}: ${current.title}`,
                    now,
                    JSON.stringify({ body: current.body, applyResult }),
                );
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Already closed by SQLite.
            }

            throw error;
        }

        return this.proposal(id)!;
    }

    rejectProposal(id: string, by: string, now: number): ProposalView {
        this.#db.exec("BEGIN IMMEDIATE");

        try {
            const current = this.proposal(id);

            if (current === undefined) {
                throw new Error(`No ledger proposal ${id}.`);
            }

            if (current.status === "approved") {
                throw new Error(`Ledger proposal ${id} was already approved.`);
            }

            if (current.status === "rejected") {
                this.#db.exec("COMMIT");

                return current;
            }

            this.#db
                .prepare(
                    `UPDATE proposals
                     SET status = 'rejected', decided_at = ?, decided_by = ?, updated_at = ?
                     WHERE id = ? AND status = 'proposed'`,
                )
                .run(now, by, now, id);
            this.#db.exec("COMMIT");
        } catch (error) {
            try {
                this.#db.exec("ROLLBACK");
            } catch {
                // Already closed by SQLite.
            }

            throw error;
        }

        return this.proposal(id)!;
    }

    changes(): {
        proposalId: string;
        kind: ProposalKind;
        target: string | null;
        summary: string;
        appliedAt: number;
        body: string;
        applyResult: Record<string, unknown>;
    }[] {
        const rows = this.#db
            .prepare(
                `SELECT c.proposal_id, c.kind, c.target, c.summary, c.applied_at, c.after_json
                 FROM changes c ORDER BY c.applied_at ASC, c.id ASC`,
            )
            .all() as Record<string, unknown>[];

        return rows.map((row) => {
            const after = jsonObject(row.after_json);

            return {
                proposalId: String(row.proposal_id),
                kind: String(row.kind) as ProposalKind,
                target: text(row.target),
                summary: String(row.summary),
                appliedAt: num(row.applied_at),
                body: typeof after.body === "string" ? after.body : "",
                applyResult:
                    after.applyResult !== null &&
                    typeof after.applyResult === "object" &&
                    !Array.isArray(after.applyResult)
                        ? (after.applyResult as Record<string, unknown>)
                        : {},
            };
        });
    }

    // ─── Weekly metrics ────────────────────────────────────────────────────

    #metrics(from: number, to: number): LedgerMetrics {
        const runRow = this.#db
            .prepare(
                `SELECT COUNT(*) AS total,
                        SUM(CASE WHEN outcome = 'done' THEN 1 ELSE 0 END) AS done,
                        SUM(CASE WHEN outcome = 'failed' THEN 1 ELSE 0 END) AS failed,
                        SUM(CASE WHEN outcome = 'aborted' THEN 1 ELSE 0 END) AS aborted,
                        COALESCE(SUM(cost), 0) AS cost,
                        COALESCE(SUM(input_tokens), 0) AS input_tokens,
                        COALESCE(SUM(output_tokens), 0) AS output_tokens,
                        COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
                        COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens
                 FROM runs WHERE ended_at > ? AND ended_at <= ?`,
            )
            .get(from, to) as Record<string, unknown>;
        const errorRow = this.#db
            .prepare(
                `SELECT COALESCE(SUM(CASE WHEN c > 1 THEN c - 1 ELSE 0 END), 0) AS repeated,
                        COALESCE(SUM(c), 0) AS total
                 FROM (
                     SELECT COUNT(*) AS c FROM tool_events
                     WHERE outcome IN ('error', 'blocked') AND error_signature IS NOT NULL
                       AND created_at > ? AND created_at <= ?
                     GROUP BY tool, error_signature, error_kind
                 )`,
            )
            .get(from, to) as Record<string, unknown>;
        const recallRow = this.#db
            .prepare(
                `SELECT COUNT(*) AS total,
                        COALESCE(SUM(CASE WHEN hit = 1 THEN 1 ELSE 0 END), 0) AS hits
                 FROM recalls WHERE created_at > ? AND created_at <= ?`,
            )
            .get(from, to) as Record<string, unknown>;
        const approvalRow = this.#db
            .prepare(
                `SELECT COUNT(*) AS requested,
                        COALESCE(SUM(CASE WHEN approval_decision = 'allow' THEN 1 ELSE 0 END), 0) AS allowed,
                        COALESCE(SUM(CASE WHEN approval_decision = 'deny' THEN 1 ELSE 0 END), 0) AS denied
                 FROM tool_events
                 WHERE outcome = 'approval' AND created_at > ? AND created_at <= ?`,
            )
            .get(from, to) as Record<string, unknown>;
        const total = num(runRow.total);
        const done = num(runRow.done);
        const toolErrors = num(errorRow.total);
        const repeatedErrors = num(errorRow.repeated);

        return {
            from,
            to,
            runs: {
                total,
                done,
                failed: num(runRow.failed),
                aborted: num(runRow.aborted),
                successRate: total > 0 ? done / total : 0,
                cost: num(runRow.cost),
                inputTokens: num(runRow.input_tokens),
                outputTokens: num(runRow.output_tokens),
                cacheReadTokens: num(runRow.cache_read_tokens),
                cacheWriteTokens: num(runRow.cache_write_tokens),
            },
            errors: {
                toolErrors,
                repeatedErrors,
                repeatErrorRate: toolErrors > 0 ? repeatedErrors / toolErrors : 0,
                failedRuns: num(runRow.failed),
            },
            recalls: { total: num(recallRow.total), hits: num(recallRow.hits) },
            approvals: {
                requested: num(approvalRow.requested),
                allowed: num(approvalRow.allowed),
                denied: num(approvalRow.denied),
            },
        };
    }

    weekly(now: number, windowDays = 7): LedgerWeeklyReport {
        const span = windowDays * DAY_MS;
        const current = this.#metrics(now - span, now);
        const previous = this.#metrics(now - 2 * span, now - span);
        const changes: LedgerChangeView[] = this.changes().map((change) => {
            const before = this.#metrics(change.appliedAt - span, change.appliedAt);
            const after = this.#metrics(change.appliedAt, Math.min(change.appliedAt + span, now));

            return {
                proposalId: change.proposalId,
                kind: change.kind,
                target: change.target,
                summary: change.summary,
                appliedAt: change.appliedAt,
                before,
                after,
                delta: {
                    successRate: after.runs.successRate - before.runs.successRate,
                    repeatErrorRate: after.errors.repeatErrorRate - before.errors.repeatErrorRate,
                    recallHits: after.recalls.hits - before.recalls.hits,
                },
            };
        });

        return {
            windowDays,
            now,
            current,
            previous,
            delta: {
                successRate: current.runs.successRate - previous.runs.successRate,
                repeatErrorRate: current.errors.repeatErrorRate - previous.errors.repeatErrorRate,
                recallHits: current.recalls.hits - previous.recalls.hits,
            },
            changes,
        };
    }

    /** Parse a stored error text into a signature pair, exported for tests of the storage boundary. */
    signatureOf(textValue: string | null | undefined): ReturnType<typeof errorSignature> {
        return errorSignature(textValue);
    }
}
