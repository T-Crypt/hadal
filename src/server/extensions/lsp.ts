/**
 * LSP diagnostics: an `lsp_diagnostics` tool reports syntax and type errors for a file from a configured stdio
 * language server, with line and column, shortly after an edit. Language servers are listed in `lsp-servers.json`
 * in the data folder, or in the LSP servers setting when that file is absent. A file with no configured server gets a
 * clear message instead of a failure.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Context } from "@earendil-works/chord/context";
import { obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";

const CONFIG_FILE = "lsp-servers.json";
const RELOAD_DEBOUNCE_MS = 150;
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_FILE_BYTES = 2_000_000;
const MAX_DIAGNOSTICS = 40;
const DIAGNOSTIC_QUIET_MS = 25;
const DEFAULT_ROOT_MARKERS = [
    ".git",
    "package.json",
    "tsconfig.json",
    "Cargo.toml",
    "go.mod",
    "pyproject.toml",
    "setup.py",
];
const SEVERITIES = ["", "error", "warning", "information", "hint"];
const LANGUAGE_IDS: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescriptreact",
    ".js": "javascript",
    ".jsx": "javascriptreact",
    ".mjs": "javascript",
    ".cjs": "javascript",
    ".py": "python",
    ".rs": "rust",
    ".go": "go",
    ".c": "c",
    ".h": "c",
    ".cc": "cpp",
    ".cpp": "cpp",
    ".hpp": "cpp",
    ".java": "java",
    ".kt": "kotlin",
    ".json": "json",
    ".md": "markdown",
    ".css": "css",
    ".html": "html",
    ".sh": "shellscript",
    ".rb": "ruby",
    ".php": "php",
    ".cs": "csharp",
    ".swift": "swift",
    ".lua": "lua",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".toml": "toml",
};

type LspServer = {
    name: string;
    command: string;
    args: string[];
    env: Record<string, string> | undefined;
    cwd: string | undefined;
    extensions: string[];
    languageId: string | undefined;
    rootMarkers: string[];
    timeoutMs: number;
    initializationOptions: unknown;
};

type LspDiagnostic = {
    range?: { start?: { line?: number; character?: number } };
    severity?: number;
    code?: string | number;
    source?: string;
    message?: string;
};

type Pending = {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
};

type Waiter = {
    uri: string;
    version: number;
    resolve: (diagnostics: LspDiagnostic[]) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
    quiet: NodeJS.Timeout | undefined;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function durationText(ms: number): string {
    return ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms)}ms`;
}

function safeMessage(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    const flat = text.replace(/\s+/g, " ").trim();

    return (flat || (error instanceof Error ? error.name : "unknown error")).slice(0, 300);
}

function isStringArray(value: unknown): value is string[] {
    return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isStringRecord(value: unknown): value is Record<string, string> {
    return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function parseServer(name: string, raw: unknown): LspServer | string {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) {
        return `invalid server name "${name}" (use letters, digits, "_" and "-")`;
    }

    if (!isRecord(raw)) {
        return `server "${name}" must be an object`;
    }

    const { command, args = [], env, cwd, languageId, rootMarkers, timeout, timeoutMs } = raw;
    const language = languageId ?? raw.language;
    const extensionsRaw = raw.extensions ?? raw.extension;

    if (typeof command !== "string" || command.trim() === "" || /[\r\n]/.test(command)) {
        return `server "${name}": command must be a non-empty one-line string`;
    }

    if (!isStringArray(args)) {
        return `server "${name}": args must be an array of strings`;
    }

    if (env !== undefined && !isStringRecord(env)) {
        return `server "${name}": env must map names to strings`;
    }

    if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "")) {
        return `server "${name}": cwd must be a non-empty string`;
    }

    const rawExtensions = typeof extensionsRaw === "string" ? [extensionsRaw] : extensionsRaw;

    if (!isStringArray(rawExtensions) || rawExtensions.length === 0) {
        return `server "${name}": extensions must be a non-empty list such as [".ts"]`;
    }

    const extensions = rawExtensions.map((ext) => ext.trim().toLowerCase());

    if (extensions.some((ext) => !/^\.[^./\\]+$/.test(ext))) {
        return `server "${name}": each extension must start with a dot, such as ".ts"`;
    }

    if (language !== undefined && (typeof language !== "string" || language.trim() === "")) {
        return `server "${name}": languageId must be a non-empty string`;
    }

    if (rootMarkers !== undefined && !isStringArray(rootMarkers)) {
        return `server "${name}": rootMarkers must be an array of strings`;
    }

    let timeoutMsValue = DEFAULT_TIMEOUT_MS;

    if (timeoutMs !== undefined) {
        if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
            return `server "${name}": timeoutMs must be a positive number of milliseconds`;
        }

        timeoutMsValue = timeoutMs;
    } else if (timeout !== undefined) {
        if (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout <= 0) {
            return `server "${name}": timeout must be a positive number of seconds`;
        }

        timeoutMsValue = timeout * 1000;
    }

    timeoutMsValue = Math.max(50, timeoutMsValue);

    return {
        name,
        command,
        args,
        env: isStringRecord(env) ? env : undefined,
        cwd: typeof cwd === "string" ? cwd : undefined,
        extensions,
        languageId: typeof language === "string" ? language.trim() : undefined,
        rootMarkers: isStringArray(rootMarkers) && rootMarkers.length > 0 ? rootMarkers : [],
        timeoutMs: timeoutMsValue,
        initializationOptions: raw.initializationOptions,
    };
}

function parseConfig(text: string, source: string): { servers: LspServer[]; errors: string[] } {
    let root: unknown;

    try {
        root = JSON.parse(text);
    } catch {
        return { servers: [], errors: [`${source} is not valid JSON.`] };
    }

    if (!isRecord(root)) {
        return { servers: [], errors: [`${source} must be a JSON object.`] };
    }

    const rawServers = root.servers ?? root.lspServers ?? root;
    const servers: LspServer[] = [];
    const errors: string[] = [];

    if (!isRecord(rawServers)) {
        return { servers, errors: [`${source} needs a "servers" object of server entries.`] };
    }

    for (const [name, raw] of Object.entries(rawServers)) {
        if (isRecord(raw) && raw.enabled === false) {
            continue;
        }

        const parsed = parseServer(name, raw);

        if (typeof parsed === "string") {
            errors.push(parsed);
        } else {
            servers.push(parsed);
        }
    }

    return { servers, errors };
}

function findRoot(file: string, markers: readonly string[]): string {
    const names = markers.length > 0 ? markers : DEFAULT_ROOT_MARKERS;
    const start = dirname(file);
    let current = start;

    for (;;) {
        if (names.some((marker) => existsSync(join(current, marker)))) {
            return current;
        }

        const parent = dirname(current);

        if (parent === current) {
            return start;
        }

        current = parent;
    }
}

function languageIdFor(file: string, server: LspServer): string {
    return server.languageId ?? LANGUAGE_IDS[extname(file).toLowerCase()] ?? "plaintext";
}

function formatDiagnostics(
    file: string,
    serverName: string,
    diagnostics: readonly LspDiagnostic[],
): string {
    if (diagnostics.length === 0) {
        return `No diagnostics for ${file} (${serverName}).`;
    }

    const sorted = [...diagnostics].sort((a, b) => {
        const lineA = a.range?.start?.line ?? 0;
        const lineB = b.range?.start?.line ?? 0;

        if (lineA !== lineB) {
            return lineA - lineB;
        }

        return (a.range?.start?.character ?? 0) - (b.range?.start?.character ?? 0);
    });
    const shown = sorted.slice(0, MAX_DIAGNOSTICS);
    const lines = shown.map((diagnostic) => {
        const line = (diagnostic.range?.start?.line ?? 0) + 1;
        const column = (diagnostic.range?.start?.character ?? 0) + 1;
        const severity = SEVERITIES[diagnostic.severity ?? 1] ?? "diagnostic";
        const message = (diagnostic.message ?? "diagnostic")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 300);
        const source = diagnostic.source === undefined ? "" : ` (${diagnostic.source})`;
        const code =
            diagnostic.code === undefined || String(diagnostic.code) === ""
                ? ""
                : ` [${String(diagnostic.code)}]`;

        return `${line}:${column} ${severity}: ${message}${source}${code}`;
    });
    const more =
        sorted.length > shown.length
            ? [`… ${sorted.length - shown.length} more diagnostics not shown.`]
            : [];

    return `${file}: ${sorted.length} diagnostic${sorted.length === 1 ? "" : "s"} (${serverName})\n${[...lines, ...more].join("\n")}`;
}

class LspConnection {
    readonly config: LspServer;
    readonly root: string;
    readonly rootUri: string;
    readonly child: ChildProcess;
    readonly cameFrom: string;
    readonly exited: Promise<void>;
    readonly #pending = new Map<number, Pending>();
    readonly #waiters = new Set<Waiter>();
    readonly #openVersions = new Map<string, number>();
    readonly #diagnostics = new Map<string, LspDiagnostic[]>();
    #buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    #nextId = 1;
    #closed = false;
    #initialized = false;
    #failure: Error | undefined;
    #alive = true;
    #startPromise: Promise<void> | undefined;
    #queue: Promise<unknown> = Promise.resolve();
    #onExit: (() => void) | undefined;

    constructor(config: LspServer, root: string, version: string) {
        this.config = config;
        this.root = root;
        this.rootUri = pathToFileURL(root).href;
        this.cameFrom = version;
        this.child = spawn(config.command, config.args, {
            cwd: config.cwd === undefined ? root : resolve(config.cwd),
            env: { ...process.env, ...(config.env ?? {}) },
            stdio: ["pipe", "pipe", "pipe"],
            detached: process.platform !== "win32",
            windowsHide: true,
        });

        this.exited = new Promise<void>((resolve) => {
            let done = false;

            const end = () => {
                if (done) {
                    return;
                }

                done = true;
                resolve();
            };

            const finish = () => {
                this.#alive = false;
                this.#fail(this.#failure ?? new Error(`LSP server "${config.name}" exited.`));
                this.#onExit?.();
            };

            this.child.once("exit", () => {
                finish();
                end();
            });
            this.child.once("error", (error) => {
                this.#failure = new Error(
                    `LSP server "${config.name}" failed to start: ${safeMessage(error)}`,
                );
                finish();
                end();
            });
            this.child.once("close", end);
        });

        this.child.stdout?.on("data", (chunk: Buffer) => this.#read(chunk));
        this.child.stderr?.on("data", () => {});
        this.child.stdin?.on("error", () => {});
    }

    onExit(listener: () => void): void {
        this.#onExit = listener;
    }

    #fail(error: Error): void {
        this.#failure = error;

        for (const waiter of [...this.#waiters]) {
            this.#dropWaiter(waiter);
            waiter.reject(error);
        }

        for (const [id, pending] of [...this.#pending]) {
            this.#pending.delete(id);
            pending.reject(error);
        }
    }

    #dropWaiter(waiter: Waiter): void {
        this.#waiters.delete(waiter);
        clearTimeout(waiter.timer);

        if (waiter.quiet !== undefined) {
            clearTimeout(waiter.quiet);
        }
    }

    #handleRaw(raw: string): void {
        let message: unknown;

        try {
            message = JSON.parse(raw);
        } catch {
            return;
        }

        if (!isRecord(message)) {
            return;
        }

        if (typeof message.method === "string") {
            if (message.id === undefined || message.id === null) {
                this.#notification(message.method, message.params);
            } else {
                this.#serverRequest(message.id, message.method, message.params);
            }

            return;
        }

        if (message.id === undefined || message.id === null) {
            return;
        }

        const id = Number(message.id);
        const pending = Number.isFinite(id) ? this.#pending.get(id) : undefined;

        if (pending === undefined) {
            return;
        }

        this.#pending.delete(id);

        if (isRecord(message.error)) {
            const code = message.error.code;
            const text =
                typeof message.error.message === "string" ? message.error.message : "error";

            pending.reject(
                new Error(`LSP error${typeof code === "number" ? ` ${code}` : ""}: ${text}`),
            );
        } else {
            pending.resolve(message.result);
        }
    }

    #read(chunk: Buffer): void {
        this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);

        for (;;) {
            const headerEnd = this.#buffer.indexOf("\r\n\r\n");

            if (headerEnd < 0) {
                return;
            }

            const header = this.#buffer.subarray(0, headerEnd).toString("ascii");
            const match = /(?:^|\r\n)content-length:\s*(\d+)/i.exec(header);
            const start = headerEnd + 4;

            if (match === null) {
                this.#buffer = this.#buffer.subarray(start);
                continue;
            }

            const length = Number(match[1]);

            if (!Number.isSafeInteger(length) || length < 0) {
                this.#buffer = this.#buffer.subarray(start);
                continue;
            }

            if (this.#buffer.length < start + length) {
                return;
            }

            const raw = this.#buffer.subarray(start, start + length).toString("utf8");

            this.#buffer = this.#buffer.subarray(start + length);
            this.#handleRaw(raw);
        }
    }

    #notification(method: string, params: unknown): void {
        if (method !== "textDocument/publishDiagnostics" || !isRecord(params)) {
            return;
        }

        const uri = typeof params.uri === "string" ? params.uri : undefined;

        if (uri === undefined) {
            return;
        }

        const diagnostics = Array.isArray(params.diagnostics)
            ? (params.diagnostics.filter(isRecord) as LspDiagnostic[])
            : [];
        const version = typeof params.version === "number" ? params.version : undefined;

        this.#diagnostics.set(uri, diagnostics);

        for (const waiter of [...this.#waiters]) {
            if (waiter.uri !== uri) {
                continue;
            }

            if (version !== undefined && Number.isInteger(version) && version < waiter.version) {
                continue;
            }

            if (waiter.quiet !== undefined) {
                clearTimeout(waiter.quiet);
            }

            waiter.quiet = setTimeout(() => {
                if (!this.#waiters.has(waiter)) {
                    return;
                }

                this.#dropWaiter(waiter);
                waiter.resolve(diagnostics);
            }, DIAGNOSTIC_QUIET_MS);
            waiter.quiet.unref();
        }
    }

    #serverRequest(id: unknown, method: string, params: unknown): void {
        let result: unknown = null;
        let error: { code: number; message: string } | undefined;

        switch (method) {
            case "workspace/configuration": {
                const items = isRecord(params) && Array.isArray(params.items) ? params.items : [];

                result = items.map(() => null);
                break;
            }

            case "workspace/workspaceFolders":
                result = [{ uri: this.rootUri, name: basename(this.root) }];
                break;
            case "workspace/applyEdit":
                result = { applied: false };
                break;
            case "client/registerCapability":
            case "client/unregisterCapability":
            case "window/workDoneProgress/create":
            case "window/showMessageRequest":
                result = null;
                break;
            default:
                error = { code: -32601, message: `Method not found: ${method}` };
                break;
        }

        this.#writeNow(
            error === undefined ? { jsonrpc: "2.0", id, result } : { jsonrpc: "2.0", id, error },
        );
    }

    #writeFrame(message: unknown, allowClosed = false): Promise<void> {
        if (
            (!allowClosed && this.#closed) ||
            this.child.stdin === null ||
            this.child.stdin.destroyed
        ) {
            return Promise.reject(new Error(`LSP server "${this.config.name}" is not running.`));
        }

        const body = Buffer.from(JSON.stringify(message), "utf8");
        const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");
        const stdin = this.child.stdin;

        return new Promise<void>((resolvePromise, reject) => {
            stdin.write(Buffer.concat([header, body]), (error) => {
                if (error) {
                    reject(error);
                } else {
                    resolvePromise();
                }
            });
        });
    }

    #writeNow(message: unknown): Promise<void> {
        return this.#writeFrame(message);
    }

    #notify(method: string, params?: unknown): Promise<void> {
        return this.#writeNow(
            params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params },
        );
    }

    #request(
        method: string,
        params: unknown,
        timeoutMs: number,
        context?: Context,
    ): Promise<unknown> {
        if (this.#closed) {
            return Promise.reject(new Error(`LSP server "${this.config.name}" is closed.`));
        }

        if (this.#failure !== undefined) {
            return Promise.reject(this.#failure);
        }

        const id = this.#nextId;
        const signal = context?.abortSignal;

        this.#nextId += 1;

        return new Promise<unknown>((resolveRequest, reject) => {
            let settled = false;
            let onAbort: (() => void) | undefined;

            const finish = (done: () => void) => {
                if (settled) {
                    return;
                }

                settled = true;
                clearTimeout(timer);
                this.#pending.delete(id);

                if (signal !== undefined && onAbort !== undefined) {
                    signal.removeEventListener("abort", onAbort);
                }

                done();
            };

            const timer = setTimeout(() => {
                finish(() =>
                    reject(
                        new Error(
                            `LSP server "${this.config.name}" did not answer ${method} within ${durationText(timeoutMs)}.`,
                        ),
                    ),
                );
            }, timeoutMs);

            timer.unref();
            this.#pending.set(id, {
                resolve: (value) => finish(() => resolveRequest(value)),
                reject: (error) => finish(() => reject(error)),
            });

            if (signal !== undefined) {
                onAbort = () =>
                    finish(() => reject(new Error(`LSP request ${method} was aborted.`)));

                if (signal.aborted) {
                    onAbort();

                    return;
                }

                signal.addEventListener("abort", onAbort, { once: true });
            }

            this.#writeNow({ jsonrpc: "2.0", id, method, params }).catch((error: unknown) =>
                finish(() => reject(error instanceof Error ? error : new Error(String(error)))),
            );
        });
    }

    async start(context: Context): Promise<void> {
        if (this.#startPromise === undefined) {
            this.#startPromise = this.#initialize(context).catch(async (error: unknown) => {
                const failure = error instanceof Error ? error : new Error(String(error));

                this.#fail(failure);
                await this.close();

                throw failure;
            });
        }

        return this.#startPromise;
    }

    async #initialize(context: Context): Promise<void> {
        await this.#request(
            "initialize",
            {
                processId: process.pid,
                clientInfo: { name: "hadal", version: this.cameFrom },
                rootPath: this.root,
                rootUri: this.rootUri,
                workspaceFolders: [{ uri: this.rootUri, name: basename(this.root) }],
                capabilities: {
                    workspace: { configuration: true, workspaceFolders: true },
                    textDocument: {
                        synchronization: { dynamicRegistration: false },
                        publishDiagnostics: { versionSupport: true },
                    },
                },
                ...(this.config.initializationOptions === undefined
                    ? {}
                    : { initializationOptions: this.config.initializationOptions }),
            },
            this.config.timeoutMs,
            context,
        );

        this.#initialized = true;
        await this.#notify("initialized", {});
    }

    get initialized(): boolean {
        return this.#initialized;
    }

    get pid(): number | undefined {
        return this.child.pid;
    }

    get alive(): boolean {
        return this.#alive;
    }

    updateDocument(
        uri: string,
        languageId: string,
        text: string,
        timeoutMs: number,
        context: Context,
    ): Promise<LspDiagnostic[]> {
        const run = () => this.#updateDocument(uri, languageId, text, timeoutMs, context);
        const next = this.#queue.then(run, run);

        this.#queue = next.catch(() => {});

        return next;
    }

    async #updateDocument(
        uri: string,
        languageId: string,
        text: string,
        timeoutMs: number,
        context: Context,
    ): Promise<LspDiagnostic[]> {
        if (this.#closed || this.#failure !== undefined) {
            throw this.#failure ?? new Error(`LSP server "${this.config.name}" is not running.`);
        }

        const previous = this.#openVersions.get(uri);
        const version = (previous ?? 0) + 1;
        const waiter = this.#newWaiter(uri, version, timeoutMs);

        this.#openVersions.set(uri, version);

        try {
            if (previous === undefined) {
                await this.#notify("textDocument/didOpen", {
                    textDocument: { uri, languageId, version, text },
                });
            } else {
                await this.#notify("textDocument/didChange", {
                    textDocument: { uri, version },
                    contentChanges: [{ text }],
                });
            }

            return await waiter.promise;
        } finally {
            this.#dropWaiter(waiter);
        }
    }

    #newWaiter(
        uri: string,
        version: number,
        timeoutMs: number,
    ): Waiter & { promise: Promise<LspDiagnostic[]> } {
        let resolveWaiter: (diagnostics: LspDiagnostic[]) => void = () => {};

        let rejectWaiter: (error: Error) => void = () => {};

        const promise = new Promise<LspDiagnostic[]>((resolvePromise, reject) => {
            resolveWaiter = resolvePromise;
            rejectWaiter = reject;
        });
        const waiter = {
            uri,
            version,
            resolve: resolveWaiter,
            reject: rejectWaiter,
            timer: setTimeout(() => {
                if (!this.#waiters.has(waiter)) {
                    return;
                }

                this.#dropWaiter(waiter);
                waiter.reject(
                    new Error(
                        `LSP server "${this.config.name}" did not report diagnostics within ${durationText(timeoutMs)}.`,
                    ),
                );
            }, timeoutMs),
            quiet: undefined,
            promise,
        } as Waiter & { promise: Promise<LspDiagnostic[]> };

        waiter.timer.unref();
        this.#waiters.add(waiter);

        return waiter;
    }

    #waitExit(ms: number): Promise<boolean> {
        return new Promise<boolean>((resolveWait) => {
            let done = false;
            const timer = setTimeout(() => {
                if (done) {
                    return;
                }

                done = true;
                resolveWait(false);
            }, ms);

            timer.unref();
            void this.exited.then(() => {
                if (done) {
                    return;
                }

                done = true;
                clearTimeout(timer);
                resolveWait(true);
            });
        });
    }

    #kill(signal: NodeJS.Signals): void {
        const pid = this.child.pid;

        if (this.child.exitCode !== null || this.child.signalCode !== null) {
            return;
        }

        if (pid !== undefined && process.platform !== "win32") {
            try {
                process.kill(-pid, signal);

                return;
            } catch {
                // Fall back to the direct child.
            }
        }

        try {
            this.child.kill(signal);
        } catch {
            // Already gone.
        }
    }

    async close(): Promise<void> {
        if (this.#closed) {
            await this.#waitExit(200);

            return;
        }

        const initialized = this.#initialized;

        this.#closed = true;
        this.#initialized = false;

        this.#fail(new Error(`LSP server "${this.config.name}" closed.`));

        if (initialized && this.#alive) {
            try {
                await this.#writeFrame(
                    {
                        jsonrpc: "2.0",
                        id: this.#nextId,
                        method: "shutdown",
                        params: null,
                    },
                    true,
                );
                this.#nextId += 1;
                await this.#writeFrame({ jsonrpc: "2.0", method: "exit", params: null }, true);
            } catch {
                // The server may already be gone: the kill below still cleans up.
            }
        }

        try {
            this.child.stdin?.end();
        } catch {
            // Already closed.
        }

        if (await this.#waitExit(300)) {
            return;
        }

        this.#kill("SIGTERM");

        if (await this.#waitExit(300)) {
            return;
        }

        this.#kill("SIGKILL");
        await this.#waitExit(200);
    }
}

export default async function createLsp(host: PocketHost, web: ExtensionWeb) {
    web.settings([
        {
            name: "servers",
            label: "LSP servers (JSON)",
            description:
                "A JSON object of stdio language servers with command, args, extensions, and optional languageId, rootMarkers, and timeout. Used when lsp-servers.json is absent from the data folder.",
            type: "text",
            secret: true,
            default: "",
        },
    ]);

    let servers: LspServer[] = [];
    let signature = "";
    let disposed = false;
    let applying: Promise<void> = Promise.resolve();
    let configTimer: NodeJS.Timeout | undefined;
    let watcher: FSWatcher | undefined;
    const processes = new Map<string, LspConnection>();

    const readConfig = (): { text?: string; source: string; error?: string } => {
        const file = join(host.dataDir, CONFIG_FILE);

        try {
            const text = readFileSync(file, "utf8");

            return text.trim() === "" ? { source: CONFIG_FILE } : { text, source: CONFIG_FILE };
        } catch (error) {
            const code = (error as { code?: string } | null)?.code;

            if (code !== "ENOENT") {
                return {
                    source: CONFIG_FILE,
                    error: `Could not read ${CONFIG_FILE}: ${safeMessage(error)}`,
                };
            }
        }

        const setting = web.setting("servers");

        if (typeof setting === "string" && setting.trim() !== "") {
            return { text: setting, source: "the LSP servers setting" };
        }

        return { source: CONFIG_FILE };
    };

    const closeProcesses = async (): Promise<void> => {
        const active = [...processes.values()];

        processes.clear();
        await Promise.all(active.map((connection) => connection.close()));
    };

    const applyConfig = (): Promise<void> => {
        const apply = async (): Promise<void> => {
            if (disposed) {
                return;
            }

            const source = readConfig();

            if (source.error !== undefined) {
                host.notice("warning", `LSP config: ${source.error}`);

                return;
            }

            const parsed =
                source.text === undefined
                    ? { servers: [] as LspServer[], errors: [] as string[] }
                    : parseConfig(source.text, source.source);

            for (const error of parsed.errors) {
                host.notice("warning", `LSP config: ${error}`);
            }

            const nextSignature = JSON.stringify(parsed.servers);

            if (nextSignature === signature) {
                return;
            }

            signature = nextSignature;
            servers = parsed.servers;

            await closeProcesses();
        };

        applying = applying.then(apply, apply);

        return applying;
    };

    await applyConfig();

    web.onDispose(
        web.onSettings(() => {
            if (!disposed) {
                void applyConfig();
            }
        }),
    );

    try {
        watcher = watch(host.dataDir, (_event, filename) => {
            const base =
                filename === null
                    ? undefined
                    : (String(filename).split(/[\\/]/).pop() ?? String(filename));

            if (base !== undefined && base !== CONFIG_FILE) {
                return;
            }

            clearTimeout(configTimer);
            configTimer = setTimeout(() => {
                configTimer = undefined;

                if (!disposed) {
                    void applyConfig();
                }
            }, RELOAD_DEBOUNCE_MS);
            configTimer.unref();
        });
        watcher.on("error", () => {});
    } catch (error) {
        host.notice("warning", `LSP config is not watched for changes: ${safeMessage(error)}`);
    }

    web.onDispose(async () => {
        disposed = true;

        if (configTimer !== undefined) {
            clearTimeout(configTimer);
            configTimer = undefined;
        }

        watcher?.close();
        watcher = undefined;
        await closeProcesses();
    });

    const diagnosticsTool = Object.assign(
        defineTool({
            name: "lsp_diagnostics",
            description:
                "Get language server diagnostics for a file: syntax and type errors with line and column, shortly after an edit. Returns a clear message when no language server is configured for that file type.",
            parameters: obj(
                {
                    path: str({
                        description:
                            "The file to check, relative to the session folder or absolute.",
                    }),
                },
                { open: true },
            ),
            replay: "safe",
            execute: async (args, api, context) => {
                const reply = (text: string) => ({
                    output: [{ type: "text" as const, text }],
                });
                const env = api.env ?? host.envFor(api.conversationId);
                const located = await env.absolutePath(args.path, context);

                if (!located.ok) {
                    return reply(`Cannot read ${args.path}: ${located.error.message}`);
                }

                const absolute = located.value;
                const extension = extname(absolute).toLowerCase();
                const server = servers.find((each) => each.extensions.includes(extension));

                if (server === undefined) {
                    return reply(
                        `No language server is configured for ${
                            extension === "" ? "files without an extension" : `${extension} files`
                        }. Add one to ${CONFIG_FILE} in the data folder or the LSP servers setting.`,
                    );
                }

                const info = await env.fileInfo(absolute, context);

                if (!info.ok) {
                    return reply(`Cannot read ${args.path}: ${info.error.message}`);
                }

                if (info.value.size > MAX_FILE_BYTES) {
                    return reply(
                        `${args.path} is too large for diagnostics (${info.value.size} bytes; the limit is ${MAX_FILE_BYTES}).`,
                    );
                }

                const read = await env.readTextFile(absolute, context);

                if (!read.ok) {
                    return reply(`Cannot read ${args.path}: ${read.error.message}`);
                }

                if (disposed) {
                    return reply("LSP diagnostics is unavailable.");
                }

                const root =
                    server.cwd === undefined
                        ? findRoot(absolute, server.rootMarkers)
                        : isAbsolute(server.cwd)
                          ? server.cwd
                          : resolve(server.cwd);
                const uri = pathToFileURL(absolute).href;
                const key = `${server.name}\0${root}`;
                let connection = processes.get(key);

                if (connection === undefined) {
                    connection = new LspConnection(server, root, host.pocketVersion);
                    const started = connection;

                    processes.set(key, started);
                    started.onExit(() => {
                        if (processes.get(key) === started) {
                            processes.delete(key);
                        }
                    });
                }

                try {
                    await connection.start(context);
                    const diagnostics = await connection.updateDocument(
                        uri,
                        languageIdFor(absolute, server),
                        read.value,
                        server.timeoutMs,
                        context,
                    );

                    return reply(formatDiagnostics(args.path, server.name, diagnostics));
                } catch (error) {
                    if (processes.get(key) === connection) {
                        processes.delete(key);
                    }

                    await connection.close().catch(() => {});

                    return reply(
                        `Language server "${server.name}" is unavailable for ${args.path}: ${safeMessage(error)}`,
                    );
                }
            },
        }),
        { annotations: { readOnlyHint: true } },
    );

    return defineExtension({
        name: "pocket-lsp",
        tools: [diagnosticsTool],
    });
}
