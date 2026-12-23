/**
 * Safe backups of HADAL's SQLite database, made with SQLite's online backup (or `VACUUM INTO` on Node versions without
 * it) so WAL content is copied consistently. HADAL calls this before opening a database that Pi Durable must migrate.
 * Backups go in `<data folder>/backups/` as `hadal-v<schema>-<UTC timestamp>.sqlite` and never overwrite an earlier one.
 */
import {
    chmodSync,
    constants,
    copyFileSync,
    existsSync,
    linkSync,
    mkdirSync,
    statSync,
    unlinkSync,
} from "node:fs";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";

/** The folder in a HADAL data folder that holds database backups. */
export const BACKUP_DIR = "backups";

/** The SQLite schema versions a migration goes from and to. */
export type PendingSqliteMigration = { from: number; to: number };

/** One backup's options: the schema version in its name, and the time for its timestamp. */
export type BackupOptions = { schemaVersion?: number; now?: Date };

/** How long a read-only connection waits for a busy database, such as a running server's writer. */
const READ_TIMEOUT_MS = 5_000;

/** A compact UTC timestamp for a backup file name, with no characters Windows refuses. */
function timestamp(date: Date): string {
    return date.toISOString().replace(/[-:.]/g, "");
}

/**
 * The SQLite schema version stored in an existing Pi Durable database, or undefined when there is no database yet, or
 * it holds no tables. A non-empty database without Pi Durable's schema table is version 0. Opens the database read-only
 * and changes no rows.
 */
export function sqliteSchemaVersion(databasePath: string): number | undefined {
    if (!existsSync(databasePath)) {
        return undefined;
    }

    const stat = statSync(databasePath);

    if (!stat.isFile()) {
        throw new Error(`${databasePath} is not a file`);
    }

    if (stat.size === 0) {
        return undefined;
    }

    const db = new sqlite.DatabaseSync(databasePath, { readOnly: true, timeout: READ_TIMEOUT_MS });

    try {
        const schema = db
            .prepare(
                "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'durable_schema'",
            )
            .get();

        if (schema === undefined) {
            const other = db
                .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' LIMIT 1")
                .get();

            return other === undefined ? undefined : 0;
        }

        const row = db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as
            { version?: unknown } | undefined;

        return typeof row?.version === "number" ? row.version : 0;
    } finally {
        db.close();
    }
}

/**
 * The migration that opening `databasePath` will run, or undefined when the database is absent, fresh, current, or
 * newer than this code supports (which fails to open rather than migrating).
 */
export function pendingSqliteMigration(databasePath: string): PendingSqliteMigration | undefined {
    const version = sqliteSchemaVersion(databasePath);

    if (version === undefined || version >= CURRENT_SQLITE_SCHEMA_VERSION) {
        return undefined;
    }

    return { from: version, to: CURRENT_SQLITE_SCHEMA_VERSION };
}

/** Check that a finished backup opens and, when its schema version is known, holds that version. */
function verifyBackup(backupPath: string, schemaVersion: number | undefined): void {
    const db = new sqlite.DatabaseSync(backupPath, { readOnly: true, timeout: READ_TIMEOUT_MS });

    try {
        db.prepare("SELECT count(*) AS tables FROM sqlite_master").get();

        if (schemaVersion !== undefined && schemaVersion > 0) {
            const row = db
                .prepare("SELECT version FROM durable_schema WHERE singleton = 1")
                .get() as { version?: unknown } | undefined;

            if (row?.version !== schemaVersion) {
                throw new Error(
                    `the backup has schema version ${String(row?.version)}, expected ${String(schemaVersion)}`,
                );
            }
        }
    } finally {
        db.close();
    }
}

/** Publish a finished temporary backup under the first unused timestamped name, never replacing an earlier file. */
function publishBackup(temp: string, backupDir: string, base: string): string {
    for (let suffix = 0; ; suffix++) {
        const candidate = join(
            backupDir,
            suffix === 0 ? `${base}.sqlite` : `${base}-${suffix}.sqlite`,
        );

        try {
            linkSync(temp, candidate);

            return candidate;
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;

            if (code === "EEXIST") {
                continue;
            }

            if (
                code === "EPERM" ||
                code === "ENOSYS" ||
                code === "EOPNOTSUPP" ||
                code === "EXDEV"
            ) {
                try {
                    copyFileSync(temp, candidate, constants.COPYFILE_EXCL);

                    return candidate;
                } catch (copyError) {
                    if ((copyError as NodeJS.ErrnoException).code === "EEXIST") {
                        continue;
                    }

                    throw copyError;
                }
            }

            throw error;
        }
    }
}

/**
 * Write a complete, standalone backup of `databasePath` into `backupDir`, using SQLite's online backup API so a live
 * WAL database is copied consistently. The backup is checked before it is published, and an earlier backup is never
 * overwritten. Returns the backup path. On failure the temporary file is removed and the source is not changed.
 */
export async function backupSqliteDatabase(
    databasePath: string,
    backupDir: string,
    options: BackupOptions = {},
): Promise<string> {
    if (!existsSync(databasePath)) {
        throw new Error(`no database at ${databasePath}`);
    }

    mkdirSync(backupDir, { recursive: true, mode: 0o700 });

    const label = options.schemaVersion === undefined ? "" : `-v${String(options.schemaVersion)}`;
    const base = `hadal${label}-${timestamp(options.now ?? new Date())}`;
    let temp = join(backupDir, `.${base}-${String(process.pid)}.tmp`);
    let serial = 1;

    while (existsSync(temp)) {
        temp = join(backupDir, `.${base}-${String(process.pid)}-${String(serial++)}.tmp`);
    }

    try {
        const source = new sqlite.DatabaseSync(databasePath, {
            readOnly: true,
            timeout: READ_TIMEOUT_MS,
        });

        try {
            const online = (
                sqlite as unknown as {
                    backup?: (db: sqlite.DatabaseSync, path: string) => Promise<number>;
                }
            ).backup;

            if (typeof online === "function") {
                await online(source, temp);
            } else {
                source.prepare("VACUUM INTO ?").run(temp);
            }
        } finally {
            source.close();
        }

        verifyBackup(temp, options.schemaVersion);
        chmodSync(temp, 0o600);

        return publishBackup(temp, backupDir, base);
    } finally {
        if (existsSync(temp)) {
            try {
                unlinkSync(temp);
            } catch {
                // The temporary file could already be gone; the backup itself is published or failed.
            }
        }
    }
}
