// One-way Pi Durable schema migrations: a 0.29 fixture database (Pi Durable 1.5.2, schema 2) migrates to schema 3 only
// after a checked backup, every row survives, later opens make no backup, and failed backups leave the source untouched.
import { type App, cleanUp, home, root, scriptedModel, work } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
    copyFileSync,
    existsSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { PocketApp } from "../src/server/app.ts";
import {
    BACKUP_DIR,
    backupSqliteDatabase,
    pendingSqliteMigration,
    sqliteSchemaVersion,
} from "../src/server/database-backup.ts";
import { DATABASE } from "../src/server/env.ts";

const REPO = join(import.meta.dirname, "..");
const FIXTURE = join(import.meta.dirname, "fixtures", "hadal-0.29.sqlite");
const SCRIPT = join(REPO, "scripts", "backup-db");
const FIXED_TIME = Date.UTC(2026, 10, 17, 12, 0, 0);

type Row = Record<string, unknown>;
type Snapshot = {
    version: number;
    conversations: Row[];
    entries: Row[];
    tasks: Row[];
    submissions: Row[];
    documents: Row[];
    documentRevisions: Row[];
    recordIds: Row[];
};

function plain(value: unknown): Row {
    return JSON.parse(JSON.stringify(value)) as Row;
}

function snapshotOf(db: DatabaseSync): Snapshot {
    const rows = (sql: string) => db.prepare(sql).all().map(plain);
    const version = (
        db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as {
            version: number;
        }
    ).version;

    return {
        version,
        conversations: rows("SELECT id, record FROM conversations ORDER BY id"),
        entries: rows(
            "SELECT id, conversation_id, head, commit_seq, record FROM entries ORDER BY id",
        ),
        tasks: rows(
            "SELECT id, conversation_id, kind, status, abort_requested, background, record FROM tasks ORDER BY id",
        ),
        submissions: rows(
            "SELECT id, conversation_id, request_id, status, record FROM submissions ORDER BY id",
        ),
        documents: rows(
            "SELECT id, kind, family, key_value, scope_kind, owner_id, created_at, retired_at, record FROM documents ORDER BY id",
        ),
        documentRevisions: rows(
            "SELECT document_id, seq, kind, version, content FROM document_revisions ORDER BY document_id, seq",
        ),
        recordIds: rows("SELECT id, record_type FROM record_ids ORDER BY id"),
    };
}

function snapshotFile(path: string): Snapshot {
    const db = new DatabaseSync(path, { readOnly: true });

    try {
        return snapshotOf(db);
    } finally {
        db.close();
    }
}

/** v3 stores indexed strings as plain text; v2 stored them as JSON string literals. */
function decodedIndexed(value: unknown): unknown {
    return typeof value === "string" && value.startsWith('"') ? JSON.parse(value) : value;
}

function expectedMigrated(before: Snapshot): Snapshot {
    return {
        version: 3,
        conversations: before.conversations,
        entries: before.entries,
        tasks: before.tasks.map((row) => ({ ...row, kind: decodedIndexed(row.kind) })),
        submissions: before.submissions.map((row) => ({
            ...row,
            request_id: decodedIndexed(row.request_id),
        })),
        documents: before.documents.map((row) => ({
            ...row,
            kind: decodedIndexed(row.kind),
            key_value: decodedIndexed(row.key_value),
        })),
        documentRevisions: before.documentRevisions,
        recordIds: before.recordIds,
    };
}

/** Every original row is still present after migration (new rows a later version adds do not hide a loss). */
function assertRowsSurvive(actual: Snapshot, expected: Snapshot): void {
    const tables = [
        "conversations",
        "entries",
        "tasks",
        "submissions",
        "documents",
        "documentRevisions",
        "recordIds",
    ] as const;

    for (const table of tables) {
        for (const row of expected[table]) {
            assert.ok(
                actual[table].some(
                    (candidate) => JSON.stringify(candidate) === JSON.stringify(row),
                ),
                `${table} lost ${JSON.stringify(row).slice(0, 160)}`,
            );
        }
    }
}

function revisionsOf(snapshot: Snapshot, documentId: number): string {
    return snapshot.documentRevisions
        .filter((row) => row.document_id === documentId)
        .map((row) => String(row.content))
        .join("\n");
}

function sha256(path: string): string {
    return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function tempDir(prefix: string): string {
    return mkdtempSync(join(root, prefix));
}

function openOn(dataDir: string, logs: string[]): Promise<App> {
    const model = scriptedModel();

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: (line) => logs.push(line),
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        browser: null,
        now: () => FIXED_TIME,
    });
}

function runBackup(args: string[]) {
    return spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: REPO,
        encoding: "utf8",
    });
}

const backupsIn = (dataDir: string) =>
    readdirSync(join(dataDir, BACKUP_DIR)).filter((name) => name.endsWith(".sqlite"));

/** Copy the fixture and put one edit in an open WAL, leaving -wal and -shm in place for the opener to meet. */
function fixtureCopyWithWal(dir: string): {
    dbPath: string;
    writer: DatabaseSync;
    notesDocumentId: number;
} {
    const dbPath = join(dir, DATABASE);

    copyFileSync(FIXTURE, dbPath);
    const writer = new DatabaseSync(dbPath);

    try {
        writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
        const notes = writer
            .prepare("SELECT id FROM documents WHERE kind = ? AND owner_id = 3")
            .get(JSON.stringify("pocket.notes")) as { id: number };
        const latest = writer
            .prepare(
                "SELECT seq FROM document_revisions WHERE document_id = ? ORDER BY seq DESC LIMIT 1",
            )
            .get(notes.id) as { seq: number };

        writer
            .prepare("UPDATE document_revisions SET content = ? WHERE document_id = ? AND seq = ?")
            .run(
                JSON.stringify({
                    text: "Check the backup before upgrading. This edit is in the WAL.",
                    rev: 1,
                    by: "owner-1",
                    at: FIXED_TIME,
                }),
                notes.id,
                latest.seq,
            );

        assert.ok(existsSync(`${dbPath}-wal`), "the WAL file exists");
        assert.ok(statSync(`${dbPath}-wal`).size > 0, "the WAL has the edit");

        return { dbPath, writer, notesDocumentId: notes.id };
    } catch (error) {
        writer.close();

        throw error;
    }
}

after(cleanUp);

test("a 0.29 fixture migrates after a backup, keeps all rows, and a second open makes no new backup", async () => {
    const dir = tempDir("migration-ok-");
    let writer: DatabaseSync | undefined;

    try {
        const { dbPath, writer: openWriter, notesDocumentId } = fixtureCopyWithWal(dir);

        writer = openWriter;

        const before = snapshotFile(dbPath);

        assert.equal(before.version, 2);
        assert.ok(before.documents.every((row) => String(row.kind).startsWith('"')));
        assert.ok(before.tasks.every((row) => String(row.kind).startsWith('"')));
        assert.ok(
            before.submissions.every(
                (row) => row.request_id === null || String(row.request_id).startsWith('"'),
            ),
        );
        assert.ok(revisionsOf(before, notesDocumentId).includes("This edit is in the WAL."));

        const logs: string[] = [];
        const app = await openOn(dir, logs);

        try {
            assert.deepEqual(
                app.sessionList().sessions.map((session) => session.title),
                ["Fixture release check"],
            );
            assert.equal(app.sessionList().archived.count, 1);
        } finally {
            await app.close();
        }

        writer.close();
        writer = undefined;

        const backups = backupsIn(dir);
        const backupPath = join(dir, BACKUP_DIR, backups[0]!);

        assert.equal(backups.length, 1);
        assert.match(backups[0]!, /^hadal-v2-\d{8}T\d{9}Z\.sqlite$/);
        assert.ok(
            logs.some(
                (line) =>
                    line.includes(backupPath) &&
                    line.includes("from version 2 to 3") &&
                    line.includes("Backed up hadal.sqlite"),
            ),
            "the backup path is logged",
        );

        // The backup is the pre-migration database, WAL edit included, with v2's quoted indexed strings.
        const backup = snapshotFile(backupPath);

        assert.deepEqual(backup, before);
        assert.equal(backup.version, 2);
        assert.ok(backup.documents.some((row) => row.kind === '"pocket.sessions"'));
        assert.ok(backup.tasks.some((row) => row.kind === '"pocket.schedule"'));
        assert.ok(backup.submissions.some((row) => row.request_id === '"u:owner-1:fixture-msg-1"'));
        assert.ok(backup.conversations.some((row) => row.id === 3));
        assert.ok(backup.conversations.some((row) => row.id === 26));
        assert.ok(backup.entries.some((row) => row.id === 13));
        assert.ok(backup.tasks.some((row) => row.id === 24 && row.status === "sleeping"));
        assert.ok(backup.documents.some((row) => row.kind === '"pi.usage"'));
        const scheduleDoc = backup.documents.find((row) => row.kind === '"pocket.schedules"')!;

        assert.match(revisionsOf(backup, Number(scheduleDoc.id)), /check the build/);
        assert.match(revisionsOf(backup, notesDocumentId), /This edit is in the WAL\./);

        // The migrated database has schema 3, plain indexed strings, and every fixture row.
        const migrated = snapshotFile(dbPath);

        assert.equal(migrated.version, 3);
        assert.ok(migrated.documents.every((row) => !String(row.kind).startsWith('"')));
        assert.ok(migrated.tasks.every((row) => !String(row.kind).startsWith('"')));
        assert.ok(
            migrated.submissions.every(
                (row) => row.request_id === null || !String(row.request_id).startsWith('"'),
            ),
        );
        assertRowsSurvive(migrated, expectedMigrated(before));
        assert.ok(migrated.documents.some((row) => row.kind === "pocket.sessions"));
        assert.ok(migrated.documents.some((row) => row.kind === "pi.agent"));
        assert.ok(migrated.documents.some((row) => row.kind === "pi.usage"));
        assert.ok(migrated.documents.some((row) => row.kind === "pocket.schedules"));
        assert.ok(migrated.documents.some((row) => row.kind === "pocket.background"));
        assert.ok(migrated.documents.some((row) => row.kind === "pocket.memory"));
        assert.ok(
            migrated.tasks.some(
                (row) => row.kind === "pocket.schedule" && row.status === "sleeping",
            ),
        );
        assert.equal(
            migrated.submissions.find((row) => row.id === 14)?.request_id,
            "u:owner-1:fixture-msg-1",
        );
        assert.match(revisionsOf(migrated, notesDocumentId), /This edit is in the WAL\./);
        const migratedSchedule = migrated.documents.find((row) => row.kind === "pocket.schedules")!;
        const migratedBackground = migrated.documents.find(
            (row) => row.kind === "pocket.background",
        )!;
        const migratedUsage = migrated.documents.find(
            (row) => row.kind === "pi.usage" && row.owner_id === 3,
        )!;

        assert.match(revisionsOf(migrated, Number(migratedSchedule.id)), /check the build/);
        assert.match(revisionsOf(migrated, Number(migratedBackground.id)), /bg1/);
        assert.match(revisionsOf(migrated, Number(migratedUsage.id)), /"input":120/);

        // Opening the current database again makes no backup and keeps every row.
        const backupHash = sha256(backupPath);
        const secondLogs: string[] = [];
        const again = await openOn(dir, secondLogs);

        try {
            assert.deepEqual(
                again.sessionList().sessions.map((session) => session.title),
                ["Fixture release check"],
            );
        } finally {
            await again.close();
        }

        assert.equal(backupsIn(dir).length, 1);
        assert.ok(!secondLogs.some((line) => line.includes("Backed up")));
        assert.equal(sha256(backupPath), backupHash);
        assert.equal(snapshotFile(dbPath).version, 3);
        assertRowsSurvive(snapshotFile(dbPath), expectedMigrated(before));
    } finally {
        writer?.close();
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a failed backup stops the app before migration and leaves the source database untouched", async () => {
    const dir = tempDir("migration-fail-");

    try {
        const dbPath = join(dir, DATABASE);

        copyFileSync(FIXTURE, dbPath);
        writeFileSync(join(dir, BACKUP_DIR), "not a folder");
        const bytes = readFileSync(dbPath);
        const before = snapshotFile(dbPath);
        const logs: string[] = [];

        await assert.rejects(
            () => openOn(dir, logs),
            (error: unknown) => {
                const message = error instanceof Error ? error.message : String(error);

                assert.match(
                    message,
                    /Could not back up hadal\.sqlite before migrating its SQLite schema from version 2 to 3/,
                );
                assert.match(message, /The database was not changed/);

                return true;
            },
        );

        assert.ok(
            readFileSync(dbPath).equals(bytes),
            "the source database is byte-for-byte unchanged",
        );
        assert.deepEqual(snapshotFile(dbPath), before);
        assert.equal(snapshotFile(dbPath).version, 2);
        assert.equal(statSync(join(dir, BACKUP_DIR)).isFile(), true);
        assert.ok(!logs.some((line) => line.includes("Backed up")));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a fresh database creates no backup, and neither does opening a current one", async () => {
    const dir = tempDir("migration-fresh-");
    const logs: string[] = [];

    try {
        const app = await openOn(dir, logs);

        await app.close();

        assert.equal(existsSync(join(dir, BACKUP_DIR)), false);
        assert.ok(!logs.some((line) => line.includes("Backed up")));
        assert.equal(sqliteSchemaVersion(join(dir, DATABASE)), 3);
        assert.equal(pendingSqliteMigration(join(dir, DATABASE)), undefined);
        assert.equal(pendingSqliteMigration(join(dir, "missing.sqlite")), undefined);

        const secondLogs: string[] = [];
        const again = await openOn(dir, secondLogs);

        await again.close();

        assert.equal(existsSync(join(dir, BACKUP_DIR)), false);
        assert.ok(!secondLogs.some((line) => line.includes("Backed up")));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("backups use distinct timestamped names and never overwrite an earlier file", async () => {
    const dir = tempDir("migration-names-");

    try {
        const dbPath = join(dir, DATABASE);

        copyFileSync(FIXTURE, dbPath);

        assert.deepEqual(pendingSqliteMigration(dbPath), { from: 2, to: 3 });

        const backupDir = join(dir, BACKUP_DIR);
        const now = new Date("2026-12-23T01:02:03.004Z");
        const first = await backupSqliteDatabase(dbPath, backupDir, { schemaVersion: 2, now });
        const bytes = readFileSync(first);
        const second = await backupSqliteDatabase(dbPath, backupDir, { schemaVersion: 2, now });

        assert.equal(basename(first), "hadal-v2-20261223T010203004Z.sqlite");
        assert.equal(basename(second), "hadal-v2-20261223T010203004Z-1.sqlite");
        assert.ok(readFileSync(first).equals(bytes), "the earlier backup is unchanged");
        assert.equal(snapshotFile(first).version, 2);
        assert.equal(snapshotFile(second).version, 2);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("scripts/backup-db backs up WAL content, refuses a missing database, and never overwrites", () => {
    const empty = tempDir("migration-cli-missing-");
    const dir = tempDir("migration-cli-");
    let writer: DatabaseSync | undefined;

    try {
        const missing = runBackup([empty]);

        assert.equal(missing.status, 1);
        assert.match(missing.stderr, /No HADAL database at .*hadal\.sqlite/);
        assert.equal(missing.stdout, "");
        assert.equal(existsSync(join(empty, BACKUP_DIR)), false);

        const help = runBackup(["--help"]);

        assert.equal(help.status, 0);
        assert.match(help.stdout, /Usage:/);
        assert.match(help.stdout, /backups/);

        const { dbPath, writer: openWriter, notesDocumentId } = fixtureCopyWithWal(dir);

        writer = openWriter;

        const source = snapshotFile(dbPath);
        const firstRun = runBackup([dir]);

        assert.equal(firstRun.status, 0, firstRun.stderr);
        const match = /^Backed up (.+) to (.+)$/m.exec(firstRun.stdout.trim());

        assert.ok(match !== null, "the backup path is printed");
        assert.equal(match[1], dbPath);

        const firstBackup = match[2]!;

        assert.ok(existsSync(firstBackup));
        assert.equal(dirname(firstBackup), join(dir, BACKUP_DIR));
        assert.match(basename(firstBackup), /^hadal-v2-\d{8}T\d{9}Z\.sqlite$/);

        const backup = snapshotFile(firstBackup);

        assert.deepEqual(backup, source);
        assert.equal(backup.version, 2);
        assert.match(revisionsOf(backup, notesDocumentId), /This edit is in the WAL\./);
        assert.ok(backup.documents.some((row) => row.kind === '"pocket.sessions"'));

        const firstBytes = readFileSync(firstBackup);
        const secondRun = runBackup(["--data", dir]);

        assert.equal(secondRun.status, 0, secondRun.stderr);
        const secondPath = secondRun.stdout.trim().replace(/^Backed up .+ to /, "");

        assert.notEqual(secondPath, firstBackup);
        assert.ok(existsSync(secondPath));
        assert.ok(readFileSync(firstBackup).equals(firstBytes), "the first backup is unchanged");
        assert.equal(backupsIn(dir).length, 2);
        assert.equal(snapshotFile(secondPath).version, 2);

        writer.close();
        writer = undefined;

        const blocked = tempDir("migration-cli-blocked-");

        try {
            const blockedPath = join(blocked, DATABASE);

            copyFileSync(FIXTURE, blockedPath);
            writeFileSync(join(blocked, BACKUP_DIR), "not a folder");
            const blockedBytes = readFileSync(blockedPath);
            const failed = runBackup([blocked]);

            assert.equal(failed.status, 1);
            assert.match(failed.stderr, /Could not back up .*hadal\.sqlite/);
            assert.match(failed.stderr, /The database was not changed/);
            assert.ok(readFileSync(blockedPath).equals(blockedBytes));
            assert.equal(statSync(join(blocked, BACKUP_DIR)).isFile(), true);
        } finally {
            rmSync(blocked, { recursive: true, force: true });
        }
    } finally {
        writer?.close();
        rmSync(empty, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
    }
});
