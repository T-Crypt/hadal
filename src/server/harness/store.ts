/**
 * Load, validate and watch `<data folder>/harness.yaml`. The file is optional: a missing file means no harness config
 * and the legacy files keep working. A changed file is reread on next use (stat signature), and a broken file never
 * replaces a working runtime: the loader reports its errors and the caller falls back safely.
 */
import { existsSync, readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { parseYaml, YamlError } from "./yaml.ts";
import { validateHarnessConfig, type HarnessConfig, type ValidationResult } from "./schema.ts";

export const HARNESS_FILE = "harness.yaml";

export type HarnessSnapshot = {
    path: string;
    exists: boolean;
    /** Present only when the file exists and validated. */
    config?: HarnessConfig;
    errors: string[];
    warnings: string[];
};

/** Parse and validate the YAML or JSON text of a harness config. */
export function decodeHarnessText(text: string, source = HARNESS_FILE): ValidationResult {
    let raw: unknown;

    try {
        raw =
            source.endsWith(".json") || text.trimStart().startsWith("{")
                ? JSON.parse(text)
                : parseYaml(text);
    } catch (error) {
        if (error instanceof YamlError) {
            return { errors: [`${source}: ${error.message}`], warnings: [] };
        }

        return {
            errors: [`${source}: ${error instanceof Error ? error.message : String(error)}`],
            warnings: [],
        };
    }

    const result = validateHarnessConfig(raw, source);

    return result;
}

export type HarnessConfigStoreOptions = {
    dataDir: string;
    file?: string;
    warn?: (line: string) => void;
};

function signatureOf(path: string): string | undefined {
    try {
        const stat = statSync(path);

        if (!stat.isFile()) {
            return undefined;
        }

        return `${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}:${stat.ino}`;
    } catch {
        return undefined;
    }
}

/**
 * Keeps the last snapshot by stat signature; `snapshot()` checks the file on next use. The file path is fixed at
 * construction. Invalid files yield errors and no config (the caller falls back); the previous good config is not
 * reused after the file changes, so an owner's edit that fixes a typo applies and one that breaks it is visible.
 */
export class HarnessConfigStore {
    readonly file: string;
    readonly #warn: ((line: string) => void) | undefined;
    #signature: string | undefined;
    #loaded = false;
    #snapshot: HarnessSnapshot;

    constructor(options: HarnessConfigStoreOptions) {
        this.file = options.file ?? join(options.dataDir, HARNESS_FILE);
        this.#warn = options.warn;
        this.#snapshot = { path: this.file, exists: false, errors: [], warnings: [] };
    }

    snapshot(): HarnessSnapshot {
        const signature = signatureOf(this.file);

        if (this.#loaded && signature === this.#signature) {
            return this.#snapshot;
        }

        this.#loaded = true;
        this.#signature = signature;

        if (signature === undefined) {
            this.#snapshot = { path: this.file, exists: false, errors: [], warnings: [] };

            return this.#snapshot;
        }

        let text: string;

        try {
            text = readFileSync(this.file, "utf8");
        } catch (error) {
            const message = `Could not read ${HARNESS_FILE}: ${error instanceof Error ? error.message : String(error)}`;

            this.#snapshot = { path: this.file, exists: true, errors: [message], warnings: [] };
            this.#warn?.(message);

            return this.#snapshot;
        }

        const decoded = decodeHarnessText(text, HARNESS_FILE);

        this.#snapshot = {
            path: this.file,
            exists: true,
            ...(decoded.config === undefined ? {} : { config: decoded.config }),
            errors: decoded.errors,
            warnings: decoded.warnings,
        };

        for (const error of decoded.errors) {
            this.#warn?.(`harness.yaml: ${error}`);
        }

        return this.#snapshot;
    }

    /** Alias for reading the current snapshot after the file's stat changes. */
    load(): HarnessSnapshot {
        return this.snapshot();
    }
}

/**
 * Watch the data folder for `harness.yaml` changes and call `onChange` (debounced). Returns a close function; errors
 * from the watcher are reported through `onError`. Callers still reread the file on next use, so a missed event is
 * safe.
 */
export function watchHarnessConfig(
    dataDir: string,
    onChange: () => void,
    options: { debounceMs?: number; onError?: (message: string) => void; fileName?: string } = {},
): () => void {
    const fileName = options.fileName ?? HARNESS_FILE;
    const debounceMs = options.debounceMs ?? 150;
    let timer: NodeJS.Timeout | undefined;
    let watcher: FSWatcher;

    try {
        watcher = watch(dataDir, (_event, filename) => {
            const base =
                filename === null
                    ? undefined
                    : (String(filename).split(/[\\/]/).pop() ?? String(filename));

            if (base !== undefined && base !== fileName) {
                return;
            }

            if (timer !== undefined) {
                clearTimeout(timer);
            }

            timer = setTimeout(() => {
                timer = undefined;
                onChange();
            }, debounceMs);
            timer.unref();
        });
        watcher.on("error", (error) => {
            options.onError?.(error instanceof Error ? error.message : String(error));
        });
    } catch (error) {
        options.onError?.(error instanceof Error ? error.message : String(error));

        return () => {};
    }

    return () => {
        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }

        watcher.close();
    };
}

/** Whether a harness config exists at the data folder's default path. */
export function harnessConfigExists(dataDir: string): boolean {
    return existsSync(join(dataDir, HARNESS_FILE));
}
