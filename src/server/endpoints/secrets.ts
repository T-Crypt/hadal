/**
 * Resolve endpoint key references at request time with a small bounded cache. Values never leave the caller that needs
 * them: errors name the reference kind or environment variable, never command output or a resolved key. A command is
 * run in a shell with a timeout and an output cap; only its trimmed single line is accepted.
 */
import { runShellCommand, type CommandOutput } from "./command.ts";
import {
    KEY_CACHE_MAX_ENTRIES,
    KEY_CACHE_TTL_MS,
    KEY_COMMAND_TIMEOUT_MS,
    MAX_KEY_BYTES,
    type EndpointKey,
} from "./types.ts";

export type KeyErrorCode =
    | "env_missing"
    | "command_failed"
    | "command_timeout"
    | "command_empty"
    | "command_invalid"
    | "command_too_large";

/** A key reference that could not be resolved. Its message is safe to show and log. */
export class KeyResolutionError extends Error {
    readonly code: KeyErrorCode;

    constructor(code: KeyErrorCode, message: string) {
        super(message);
        this.code = code;
        this.name = "KeyResolutionError";
    }
}

export type KeyResolverOptions = {
    /** Run the shell command; tests inject a fake. Defaults to `runShellCommand`. */
    runCommand?: (
        command: string,
        options: { timeoutMs: number; maxBytes: number },
    ) => Promise<CommandOutput>;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    ttlMs?: number;
    maxEntries?: number;
    timeoutMs?: number;
    maxBytes?: number;
};

export class KeyResolver {
    readonly #runCommand: NonNullable<KeyResolverOptions["runCommand"]>;
    readonly #env: NodeJS.ProcessEnv;
    readonly #now: () => number;
    readonly #ttlMs: number;
    readonly #maxEntries: number;
    readonly #timeoutMs: number;
    readonly #maxBytes: number;
    /** In memory only, bounded by entries and TTL; cleared on close. */
    readonly #cache = new Map<string, { value: string; at: number }>();

    constructor(options: KeyResolverOptions = {}) {
        this.#runCommand = options.runCommand ?? runShellCommand;
        this.#env = options.env ?? process.env;
        this.#now = options.now ?? Date.now;
        this.#ttlMs = options.ttlMs ?? KEY_CACHE_TTL_MS;
        this.#maxEntries = options.maxEntries ?? KEY_CACHE_MAX_ENTRIES;
        this.#timeoutMs = options.timeoutMs ?? KEY_COMMAND_TIMEOUT_MS;
        this.#maxBytes = options.maxBytes ?? MAX_KEY_BYTES;
    }

    /**
     * Resolve a key reference. Returns undefined for `none`. For `env-or-command`, a non-empty variable wins and the
     * command runs only when it is unset. No value is cached past the TTL or entry cap.
     */
    async resolve(key: EndpointKey): Promise<string | undefined> {
        if (key.kind === "none") {
            return undefined;
        }

        if (key.kind === "env" || key.kind === "env-or-command") {
            const value = this.#env[key.env]?.trim();

            if (value !== undefined && value !== "") {
                return value;
            }

            if (key.kind === "env") {
                throw new KeyResolutionError(
                    "env_missing",
                    `Key environment variable ${key.env} is not set.`,
                );
            }
        }

        const command = key.command;
        const cacheKey =
            key.kind === "env-or-command" ? `both:${key.env}\n${command}` : `command:${command}`;
        const cached = this.#cached(cacheKey);

        if (cached !== undefined) {
            return cached;
        }

        const output = await this.#runCommand(command, {
            timeoutMs: this.#timeoutMs,
            maxBytes: this.#maxBytes,
        });

        if (output.timedOut) {
            throw new KeyResolutionError(
                "command_timeout",
                `Key command timed out after ${String(this.#timeoutMs)} ms.`,
            );
        }

        if (output.overflow) {
            throw new KeyResolutionError(
                "command_too_large",
                "Key command produced too much output.",
            );
        }

        if (output.spawnError === "failed") {
            throw new KeyResolutionError("command_failed", "Key command could not start.");
        }

        if (output.code !== 0) {
            throw new KeyResolutionError(
                "command_failed",
                `Key command failed (exit code ${output.code === null ? "unknown" : String(output.code)}).`,
            );
        }

        const value = output.stdout.trim();

        if (value === "") {
            throw new KeyResolutionError("command_empty", "Key command returned no key.");
        }

        if (/[\r\n\0]/.test(value)) {
            throw new KeyResolutionError(
                "command_invalid",
                "Key command returned more than one line.",
            );
        }

        if (value.length > this.#maxBytes) {
            throw new KeyResolutionError(
                "command_too_large",
                "Key command returned too much output.",
            );
        }

        this.#store(cacheKey, value);

        return value;
    }

    /** Drop every cached key (on close or config reload). */
    clear(): void {
        this.#cache.clear();
    }

    /** Number of cached entries, expired ones excluded (for health and tests). */
    get size(): number {
        for (const [key, entry] of this.#cache) {
            if (this.#now() - entry.at >= this.#ttlMs) {
                this.#cache.delete(key);
            }
        }

        return this.#cache.size;
    }

    #cached(key: string): string | undefined {
        if (this.#ttlMs <= 0 || this.#maxEntries <= 0) {
            return undefined;
        }

        const entry = this.#cache.get(key);

        if (entry === undefined) {
            return undefined;
        }

        if (this.#now() - entry.at >= this.#ttlMs) {
            this.#cache.delete(key);

            return undefined;
        }

        return entry.value;
    }

    #store(key: string, value: string): void {
        if (this.#ttlMs <= 0 || this.#maxEntries <= 0) {
            return;
        }

        const now = this.#now();

        for (const [each, entry] of this.#cache) {
            if (now - entry.at >= this.#ttlMs) {
                this.#cache.delete(each);
            }
        }

        if (this.#cache.has(key)) {
            this.#cache.delete(key);
        }

        this.#cache.set(key, { value, at: now });

        while (this.#cache.size > this.#maxEntries) {
            const first = this.#cache.keys().next().value;

            if (first === undefined) {
                break;
            }

            this.#cache.delete(first);
        }
    }
}

/** Parse an OpenAI-compatible `/models` answer into bounded model ids; throws on an unusable answer. */
export function parseOpenAIModelIds(body: unknown): string[] {
    const data = (body as { data?: unknown } | null)?.data;

    if (!Array.isArray(data)) {
        throw new Error("The model list has no data array.");
    }

    const seen = new Set<string>();

    for (const entry of data) {
        if (seen.size >= 500) {
            break;
        }

        const id = (entry as { id?: unknown } | null)?.id;

        if (typeof id === "string") {
            const trimmed = id.trim();

            if (trimmed !== "" && trimmed.length <= 200 && !/[\r\n\0]/.test(trimmed)) {
                seen.add(trimmed);
            }
        }
    }

    return [...seen];
}
