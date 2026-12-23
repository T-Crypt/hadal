/**
 * The run ledger's SQLite schema and migrations. `PRAGMA user_version` holds the schema version, so an existing
 * ledger opens with its rows and a newer schema is refused instead of being written by older code.
 */
import type { DatabaseSync } from "node:sqlite";

export const LEDGER_SCHEMA_VERSION = 1;

/** Version 1: runs, tool events, recalls, proposals, and the approved-change log. */
export const LEDGER_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL UNIQUE,
    session_id INTEGER,
    audience TEXT NOT NULL DEFAULT 'session',
    model TEXT,
    provider TEXT,
    profile TEXT,
    task_kind TEXT NOT NULL DEFAULT 'general',
    outcome TEXT NOT NULL,
    started_at INTEGER NOT NULL,
    ended_at INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cache_read_tokens INTEGER NOT NULL DEFAULT 0,
    cache_write_tokens INTEGER NOT NULL DEFAULT 0,
    cost REAL NOT NULL DEFAULT 0,
    error_signature TEXT,
    error_kind TEXT,
    approval_needed INTEGER NOT NULL DEFAULT 0,
    approval_decision TEXT
);
CREATE INDEX IF NOT EXISTS runs_ended_at ON runs (ended_at);
CREATE INDEX IF NOT EXISTS runs_outcome ON runs (outcome, ended_at);
CREATE INDEX IF NOT EXISTS runs_signature ON runs (error_signature, error_kind);

CREATE TABLE IF NOT EXISTS tool_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL UNIQUE,
    run_id TEXT,
    session_id INTEGER,
    audience TEXT NOT NULL DEFAULT 'session',
    tool TEXT NOT NULL,
    outcome TEXT NOT NULL,
    error_signature TEXT,
    error_kind TEXT,
    repaired INTEGER NOT NULL DEFAULT 0,
    retry_of TEXT,
    fix_for TEXT,
    approval_id TEXT,
    approval_needed INTEGER NOT NULL DEFAULT 0,
    approval_decision TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tool_events_created ON tool_events (created_at);
CREATE INDEX IF NOT EXISTS tool_events_error ON tool_events (outcome, error_signature, error_kind);
CREATE INDEX IF NOT EXISTS tool_events_session ON tool_events (session_id, tool, created_at);

CREATE TABLE IF NOT EXISTS recalls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT UNIQUE,
    session_id INTEGER,
    audience TEXT NOT NULL DEFAULT 'session',
    signature TEXT,
    tool TEXT,
    hit INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL DEFAULT 'hint',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS recalls_created ON recalls (created_at);

CREATE TABLE IF NOT EXISTS proposals (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    target TEXT,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    evidence TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'proposed',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_by TEXT,
    applied_at INTEGER,
    apply_result TEXT
);
CREATE INDEX IF NOT EXISTS proposals_status ON proposals (status, updated_at);

CREATE TABLE IF NOT EXISTS changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    proposal_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    target TEXT,
    summary TEXT NOT NULL,
    applied_at INTEGER NOT NULL,
    after_json TEXT
);
CREATE INDEX IF NOT EXISTS changes_applied ON changes (applied_at);
`;

/** Create or check the ledger schema. Safe to run on every open, and under two connections at once. */
export function migrateLedger(db: DatabaseSync): void {
    const version = schemaVersion(db);

    if (version > LEDGER_SCHEMA_VERSION) {
        throw new Error(
            `ledger.sqlite has schema version ${String(version)}; this HADAL knows ${String(LEDGER_SCHEMA_VERSION)}`,
        );
    }

    if (version === LEDGER_SCHEMA_VERSION) {
        return;
    }

    db.exec("BEGIN IMMEDIATE");

    try {
        const again = schemaVersion(db);

        if (again > LEDGER_SCHEMA_VERSION) {
            throw new Error(
                `ledger.sqlite has schema version ${String(again)}; this HADAL knows ${String(LEDGER_SCHEMA_VERSION)}`,
            );
        }

        if (again < LEDGER_SCHEMA_VERSION) {
            db.exec(LEDGER_SCHEMA_V1);
            db.exec(`PRAGMA user_version = ${String(LEDGER_SCHEMA_VERSION)}`);
        }

        db.exec("COMMIT");
    } catch (error) {
        try {
            db.exec("ROLLBACK");
        } catch {
            // The transaction may already be closed by SQLite after an error.
        }

        throw error;
    }
}

export function schemaVersion(db: DatabaseSync): number {
    const row = db.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;

    return Number(row?.user_version ?? 0);
}
