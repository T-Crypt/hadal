/**
 * The endpoint registry: strict config loading, health and model discovery with backoff, bounded queue and cache
 * affinity state, endpoint selection, and OpenAI-compatible provider registration. All live state is in memory and
 * bounded; health checks run on unref'd timers and nothing else touches the network. Keys are resolved through
 * KeyResolver only when a probe, discovery, or status refresh needs one, and no resolved key is stored in status,
 * logs, or provider configuration.
 */
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { HttpError } from "../errors.ts";
import { BerthAdapter, type BerthStatusResult } from "./berth.ts";
import {
    endpointSummary,
    EndpointsConfigError,
    endpointsFilePath,
    keySourceLabel,
    loadEndpointsConfigFile,
    type EndpointConfigSummary,
} from "./config.ts";
import {
    type ModelHelmAdapter,
    type ModelHelmStatus,
    UnconfiguredModelHelmAdapter,
    uncheckedModelHelmStatus,
} from "./modelhelm.ts";
import {
    EndpointQueue,
    EndpointUnavailableError,
    QueueFullError,
    type QueueAcquireOptions,
    type QueueLease,
    type QueueWaitInfo,
    RequestAbortedError,
} from "./queue.ts";
import { KeyResolutionError, KeyResolver, parseOpenAIModelIds } from "./secrets.ts";
import {
    AFFINITY_TTL_MS,
    DISCOVERY_TIMEOUT_MAX_MS,
    ENDPOINTS_SCHEMA_VERSION,
    MAX_AFFINITY_ENTRIES,
    MAX_BODY_BYTES,
    type EndpointConfig,
    type EndpointHealthState,
    type EndpointKey,
    type EndpointLocality,
    type EndpointsConfig,
} from "./types.ts";

const LOCALITY_RANK: Record<EndpointLocality, number> = {
    loopback: 0,
    lan: 1,
    tailnet: 2,
    cloud: 3,
};

/** The provider id an endpoint registers in HADAL's model runtime. */
export function providerIdFor(name: string): string {
    return `endpoint-${name}`;
}

/** Pi's `models.json` syntax for a key reference: env interpolation, request-time command, or the no-key literal. */
export function piApiKeySpec(key: EndpointKey, env: NodeJS.ProcessEnv = process.env): string {
    switch (key.kind) {
        case "none":
            return "none";
        case "env":
            return `$${key.env}`;
        case "command":
            return `!${key.command}`;

        case "env-or-command": {
            const value = env[key.env]?.trim();

            return value !== undefined && value !== "" ? `$${key.env}` : `!${key.command}`;
        }
    }
}

/** Health check delay after `failures` consecutive failures: interval, then doubling up to the cap. */
export function healthDelayMs(failures: number, intervalMs: number, backoffMaxMs: number): number {
    if (failures <= 0) {
        return intervalMs;
    }

    const exponent = Math.min(30, failures - 1);

    return Math.min(intervalMs * 2 ** exponent, Math.max(intervalMs, backoffMaxMs));
}

export type ModelRegistryLike = {
    registerProvider(id: string, config: ProviderConfig): void;
    unregisterProvider(id: string): void;
    getProvider(id: string): unknown;
};

export type EndpointSelection = {
    endpoint: string;
    provider: string;
    model: string;
    state: EndpointHealthState;
    locality: EndpointLocality;
    cached: boolean;
    moved: boolean;
    movedFrom?: string;
    free: boolean;
    inFlight: number;
    queued: number;
    waiting: number;
    waitEstimateMs: number;
    reason: string;
};

export type SelectRequest = {
    model: string;
    sessionId?: string;
    personId?: string;
    exclude?: Iterable<string>;
};

export type SelectResult =
    | { ok: true; selection: EndpointSelection }
    | {
          ok: false;
          code: "no_endpoint_for_model" | "all_unavailable";
          reason: string;
      };

export type AcquireRequest = SelectRequest & {
    signal?: AbortSignal;
    onWait?: (info: QueueWaitInfo) => void;
};

export type EndpointLease = {
    endpoint: string;
    provider: string;
    model: string;
    selection: EndpointSelection;
    moved: boolean;
    movedFrom?: string;
    position: number;
    waitEstimateMs: number;
    queuedMs: number;
    release: () => void;
};

/** No endpoint can serve the request; the message says what a person can do about it. */
export class EndpointSelectionError extends Error {
    readonly code: string;

    constructor(message: string, code: string) {
        super(message);
        this.name = "EndpointSelectionError";
        this.code = code;
    }
}

export type EndpointQueueJson = {
    model: string;
    waiting: number;
    oldestWaitMs: number;
    waitEstimateMs: number;
};

export type EndpointRuntimeStatus = {
    name: string;
    kind: EndpointConfig["kind"];
    baseUrl: string;
    provider: string;
    providerRegistered: boolean;
    providerError?: string;
    locality: EndpointLocality;
    concurrency: number;
    timeout: number;
    models: string[];
    configuredModels: string[];
    discoveredModels: string[];
    discoveryAt?: number;
    discoveryError?: string;
    keySource: string;
    headers: string[];
    state: EndpointHealthState;
    reason?: string;
    checkedAt?: number;
    lastOkAt?: number;
    consecutiveFailures: number;
    nextCheckAt?: number;
    lastProbeLatencyMs?: number;
    inFlight: number;
    queued: number;
    avgLatencyMs?: number;
    waitEstimateMs: number;
    queues: EndpointQueueJson[];
    berth?: BerthStatusResult;
};

export type EndpointsStatus = {
    schemaVersion: typeof ENDPOINTS_SCHEMA_VERSION;
    file?: string;
    configError?: string;
    started: boolean;
    generatedAt: number;
    endpoints: EndpointRuntimeStatus[];
    adapters: { modelhelm: ModelHelmStatus };
    totals: {
        endpoints: number;
        healthy: number;
        degraded: number;
        unavailable: number;
        inFlight: number;
        queued: number;
    };
};

export type EndpointsHealth = {
    ok: boolean;
    generatedAt: number;
    endpoints: { name: string; state: EndpointHealthState; reason?: string }[];
    modelhelm: boolean;
};

export type RefreshOptions = {
    name?: string;
    health?: boolean;
    discover?: boolean;
    berth?: boolean;
    adapters?: boolean;
};

type Runtime = {
    config: EndpointConfig;
    state: EndpointHealthState;
    reason?: string;
    checkedAt?: number;
    lastOkAt?: number;
    failures: number;
    nextCheckAt?: number;
    lastProbeLatencyMs?: number;
    discovered: string[];
    discoveryAt?: number;
    discoveryError?: string;
    queue: EndpointQueue;
    timer?: NodeJS.Timeout;
    providerRegistered: boolean;
    providerError?: string;
    berth?: BerthStatusResult;
};

export type EndpointRegistryOptions = {
    dataDir?: string;
    file?: string;
    fetch?: typeof fetch;
    now?: () => number;
    keys?: KeyResolver;
    berth?: BerthAdapter;
    modelhelm?: ModelHelmAdapter;
    onModelsChanged?: () => void;
    log?: (line: string) => void;
};

function joinUrl(baseUrl: string, path: string): string {
    return `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
}

function safeFetchReason(error: unknown): string {
    const name = (error as { name?: unknown } | null)?.name;

    return name === "TimeoutError" || name === "AbortError" ? "timed out" : "network error";
}

function sameModels(a: readonly string[], b: readonly string[]): boolean {
    return a.length === b.length && a.every((value, index) => value === b[index]);
}

async function limitedText(response: Response, max: number): Promise<string> {
    const reader = response.body?.getReader();

    if (reader === undefined) {
        return "";
    }

    const chunks: Uint8Array[] = [];
    let size = 0;

    for (;;) {
        const { done, value } = await reader.read();

        if (done) {
            break;
        }

        size += value.byteLength;

        if (size > max) {
            await reader.cancel().catch(() => {});

            throw new Error("too large");
        }

        chunks.push(value);
    }

    return Buffer.concat(chunks).toString("utf8");
}

function runtimeModels(runtime: Runtime): string[] {
    const seen = new Set(runtime.config.models);
    const out = [...runtime.config.models];

    for (const model of runtime.discovered) {
        if (!seen.has(model)) {
            seen.add(model);
            out.push(model);
        }
    }

    return out;
}

function safeErrorLine(error: unknown): string {
    const line = error instanceof Error ? error.message : String(error);

    return line.replace(/\s+/g, " ").slice(0, 200);
}

export class EndpointRegistry {
    readonly #file: string | undefined;
    readonly #fetch: typeof fetch;
    readonly #now: () => number;
    readonly #keys: KeyResolver;
    readonly #berth: BerthAdapter;
    readonly #modelhelm: ModelHelmAdapter;
    readonly #onModelsChanged: () => void;
    readonly #log: (line: string) => void;
    readonly #runtimes = new Map<string, Runtime>();
    readonly #probing = new Map<string, Promise<void>>();
    readonly #registered = new Set<string>();
    readonly #affinity = new Map<string, { endpoint: string; at: number }>();
    #models: ModelRegistryLike | undefined;
    #configError: string | undefined;
    #started = false;
    #modelhelmStatus: ModelHelmStatus | undefined;

    constructor(options: EndpointRegistryOptions = {}) {
        this.#file =
            options.file ??
            (options.dataDir === undefined ? undefined : endpointsFilePath(options.dataDir));
        this.#fetch = options.fetch ?? fetch;
        this.#now = options.now ?? Date.now;
        this.#keys = options.keys ?? new KeyResolver({ now: this.#now });
        this.#berth = options.berth ?? new BerthAdapter({ now: this.#now });
        this.#modelhelm = options.modelhelm ?? new UnconfiguredModelHelmAdapter(this.#now);
        this.#onModelsChanged = options.onModelsChanged ?? (() => {});
        this.#log = options.log ?? (() => {});
    }

    /** The endpoints file this registry watches when opened with a data folder or file. */
    get file(): string | undefined {
        return this.#file;
    }

    /** A safe summary of every configured endpoint. */
    list(): EndpointConfigSummary[] {
        return [...this.#runtimes.values()].map((runtime) => endpointSummary(runtime.config));
    }

    /** Read the config file strictly. A failure clears the runtime state and is rethrown. */
    load(): EndpointsConfig {
        try {
            const config: EndpointsConfig =
                this.#file === undefined
                    ? { schemaVersion: ENDPOINTS_SCHEMA_VERSION, endpoints: [] }
                    : loadEndpointsConfigFile(this.#file);

            this.configure(config);

            return config;
        } catch (error) {
            this.#configError =
                error instanceof EndpointsConfigError
                    ? error.message
                    : "Could not read endpoints.json.";

            this.#clearRuntimes();

            throw error;
        }
    }

    /** Replace the configured endpoints with a parsed config (used by tests and after loading). */
    configure(config: EndpointsConfig): void {
        this.#clearRuntimes();
        this.#configError = undefined;

        for (const endpoint of config.endpoints) {
            const queue = new EndpointQueue({
                endpoint: endpoint.name,
                concurrency: endpoint.concurrency,
                now: this.#now,
            });
            const runtime: Runtime = {
                config: endpoint,
                state: "degraded",
                reason: "not checked yet",
                failures: 0,
                discovered: [],
                queue,
                providerRegistered: false,
            };

            this.#runtimes.set(endpoint.name, runtime);
        }

        this.#registerAll();
    }

    /** Attach HADAL's model runtime so endpoint providers can be registered. */
    attach(models: ModelRegistryLike): void {
        this.#models = models;

        if (this.#runtimes.size > 0) {
            this.#registerAll();
        }
    }

    /** Initial health/model refresh, plus adapter status. */
    async open(): Promise<void> {
        await this.refresh();
    }

    /** Start periodic health probes on unref'd timers. */
    start(): void {
        if (this.#started) {
            return;
        }

        this.#started = true;

        for (const runtime of this.#runtimes.values()) {
            this.#schedule(runtime, 0);
        }

        void this.refreshAdapters().catch(() => {});
    }

    /** Stop timers, reject queued requests, unregister providers, and clear cached keys. */
    close(): void {
        this.#started = false;

        for (const runtime of this.#runtimes.values()) {
            if (runtime.timer !== undefined) {
                clearTimeout(runtime.timer);
                runtime.timer = undefined;
            }

            runtime.queue.drain("Endpoint registry closed.");
        }

        this.#unregisterAll();
        this.#keys.clear();
        this.#affinity.clear();
    }

    /** Current status snapshot; never contacts an endpoint. */
    status(): EndpointsStatus {
        const now = this.#now();
        const endpoints = [...this.#runtimes.values()].map((runtime) =>
            this.#statusOf(runtime, now),
        );
        const totals = {
            endpoints: endpoints.length,
            healthy: endpoints.filter((endpoint) => endpoint.state === "healthy").length,
            degraded: endpoints.filter((endpoint) => endpoint.state === "degraded").length,
            unavailable: endpoints.filter((endpoint) => endpoint.state === "unavailable").length,
            inFlight: endpoints.reduce((sum, endpoint) => sum + endpoint.inFlight, 0),
            queued: endpoints.reduce((sum, endpoint) => sum + endpoint.queued, 0),
        };

        return {
            schemaVersion: ENDPOINTS_SCHEMA_VERSION,
            ...(this.#file === undefined ? {} : { file: this.#file }),
            ...(this.#configError === undefined ? {} : { configError: this.#configError }),
            started: this.#started,
            generatedAt: now,
            endpoints,
            adapters: {
                modelhelm: this.#modelhelmStatus ?? uncheckedModelHelmStatus(now),
            },
            totals,
        };
    }

    /** A short health view for the owner route and CLI. */
    health(): EndpointsHealth {
        const status = this.status();
        const endpoints = status.endpoints.map((endpoint) => ({
            name: endpoint.name,
            state: endpoint.state,
            ...(endpoint.reason === undefined ? {} : { reason: endpoint.reason }),
        }));

        return {
            ok:
                status.configError === undefined &&
                endpoints.every((endpoint) => endpoint.state === "healthy"),
            generatedAt: status.generatedAt,
            endpoints,
            modelhelm: status.adapters.modelhelm.available,
        };
    }

    /** Resolve a key reference now (no logging; discards the value after the caller uses it). */
    resolveKey(name: string): Promise<string | undefined> {
        const runtime = this.#runtime(name);

        return this.#keys.resolve(runtime.config.key);
    }

    /**
     * Probe one endpoint now: health check, opportunistic `/models` discovery, failure counting, and removal with
     * queue migration at the threshold. Concurrent probes of one endpoint share a request.
     */
    probeEndpoint(name: string): Promise<EndpointRuntimeStatus> {
        const runtime = this.#runtime(name);
        let pending = this.#probing.get(name);

        if (pending === undefined) {
            pending = this.#probe(runtime).finally(() => {
                this.#probing.delete(name);
            });
            this.#probing.set(name, pending);
        }

        return pending.then(() => this.#statusOf(runtime, this.#now()));
    }

    /** Discover an endpoint's model list from `GET <baseUrl>/models` with a bounded timeout. */
    async refreshModels(
        name: string,
    ): Promise<{ name: string; models: string[]; discovered: string[]; error?: string }> {
        const runtime = this.#runtime(name);
        const endpoint = runtime.config;
        const timeoutMs = Math.min(endpoint.timeout, DISCOVERY_TIMEOUT_MAX_MS);

        let key: string | undefined;

        try {
            key = await this.#keys.resolve(endpoint.key);
        } catch (error) {
            const message =
                error instanceof KeyResolutionError ? `key: ${error.message}` : "key unavailable";

            runtime.discoveryError = message;

            return {
                name,
                models: runtimeModels(runtime),
                discovered: [...runtime.discovered],
                error: message,
            };
        }

        const headers: Record<string, string> = {
            accept: "application/json",
            ...endpoint.headers,
        };

        if (key !== undefined) {
            headers.authorization = `Bearer ${key}`;
        }

        let response: Response;

        try {
            response = await this.#fetch(joinUrl(endpoint.baseUrl, "/models"), {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch (error) {
            const message =
                safeFetchReason(error) === "timed out"
                    ? `Discovery timed out after ${String(timeoutMs)} ms.`
                    : "Discovery could not reach the endpoint.";

            runtime.discoveryError = message;

            return {
                name,
                models: runtimeModels(runtime),
                discovered: [...runtime.discovered],
                error: message,
            };
        }

        if (!response.ok) {
            await response.body?.cancel().catch(() => {});

            const message = `The endpoint answered ${String(response.status)} for /models.`;

            runtime.discoveryError = message;

            return {
                name,
                models: runtimeModels(runtime),
                discovered: [...runtime.discovered],
                error: message,
            };
        }

        try {
            const ids = parseOpenAIModelIds(
                JSON.parse(await limitedText(response, MAX_BODY_BYTES)),
            );

            runtime.discoveryAt = this.#now();
            runtime.discoveryError = undefined;
            const changed = !sameModels(runtime.discovered, ids);

            runtime.discovered = ids;

            if (changed) {
                this.#syncProvider(runtime);
            }

            return { name, models: runtimeModels(runtime), discovered: [...ids] };
        } catch {
            const message = "The endpoint's model list could not be read.";

            runtime.discoveryError = message;

            return {
                name,
                models: runtimeModels(runtime),
                discovered: [...runtime.discovered],
                error: message,
            };
        }
    }

    /** Refresh health, models, Berth status, and the ModelHelm adapter snapshot. */
    async refresh(options: RefreshOptions = {}): Promise<EndpointsStatus> {
        const health = options.health ?? true;
        const discover = options.discover ?? true;
        const berth = options.berth ?? true;
        const adapters = options.adapters ?? true;
        let targets = [...this.#runtimes.values()];

        if (options.name !== undefined) {
            targets = [this.#runtime(options.name)];
        }

        const work = targets.map(async (runtime) => {
            const config = runtime.config;

            if (health) {
                await this.probeEndpoint(config.name);
            }

            if (discover && (!health || config.health.path !== "/models")) {
                await this.refreshModels(config.name);
            }

            if (berth && config.kind === "berth") {
                runtime.berth = await this.#berth.status();
            }
        });

        const adapterWork = adapters ? this.refreshModelHelm() : Promise.resolve();

        await Promise.all([...work, adapterWork]);

        return this.status();
    }

    /** Ask the ModelHelm adapter for its status snapshot. */
    async refreshModelHelm(): Promise<ModelHelmStatus> {
        try {
            this.#modelhelmStatus = await this.#modelhelm.status();
        } catch {
            this.#modelhelmStatus = {
                available: false,
                transport: "mcp-stdio",
                checkedAt: this.#now(),
                contract: (await new UnconfiguredModelHelmAdapter(this.#now).status()).contract,
                reason: "ModelHelm adapter failed to report status.",
            };
        }

        return this.#modelhelmStatus;
    }

    /** Refresh only the external adapter snapshots (ModelHelm and configured Berth endpoints). */
    async refreshAdapters(): Promise<void> {
        const berthWork = [...this.#runtimes.values()]
            .filter((runtime) => runtime.config.kind === "berth")
            .map(async (runtime) => {
                runtime.berth = await this.#berth.status();
            });

        await Promise.all([this.refreshModelHelm(), ...berthWork]);
    }

    /** Pick the best eligible endpoint for a model without acquiring a slot. */
    select(request: SelectRequest): SelectResult {
        const model = request.model;
        const excluded = new Set(request.exclude ?? []);
        const modelEndpoints = [...this.#runtimes.values()].filter((runtime) =>
            runtimeModels(runtime).includes(model),
        );

        if (modelEndpoints.length === 0) {
            return {
                ok: false,
                code: "no_endpoint_for_model",
                reason: `No endpoint serves model "${model}". Add it to endpoints.json or an endpoint's models list.`,
            };
        }

        const candidates = modelEndpoints.filter(
            (runtime) => !excluded.has(runtime.config.name) && runtime.state !== "unavailable",
        );

        if (candidates.length === 0) {
            const details = modelEndpoints
                .map((runtime) => {
                    const why =
                        runtime.state === "unavailable"
                            ? (runtime.reason ?? "unavailable")
                            : "excluded";

                    return `${runtime.config.name} (${why})`;
                })
                .join(", ");

            return {
                ok: false,
                code: "all_unavailable",
                reason: `Every endpoint that serves model "${model}" is unavailable: ${details}. Check the endpoint or run POST /api/x/endpoints/refresh.`,
            };
        }

        const affinity =
            request.sessionId === undefined
                ? undefined
                : this.#affinityFor(request.sessionId, model);
        const ranked = candidates
            .map((runtime) => {
                const free = runtime.queue.hasRoom();
                const cached = affinity === runtime.config.name;
                const waiting = runtime.queue.waitingFor(model);
                const waitEstimateMs = runtime.queue.waitEstimateForNew(model);

                return { runtime, free, cached, waiting, waitEstimateMs };
            })
            .sort((a, b) => {
                const health =
                    (a.runtime.state === "healthy" ? 0 : 1) -
                    (b.runtime.state === "healthy" ? 0 : 1);

                if (health !== 0) {
                    return health;
                }

                const room = (a.free ? 0 : 1) - (b.free ? 0 : 1);

                if (room !== 0) {
                    return room;
                }

                const cache = (a.cached ? 0 : 1) - (b.cached ? 0 : 1);

                if (cache !== 0) {
                    return cache;
                }

                if (a.waitEstimateMs !== b.waitEstimateMs) {
                    return a.waitEstimateMs - b.waitEstimateMs;
                }

                const locality =
                    LOCALITY_RANK[a.runtime.config.locality] -
                    LOCALITY_RANK[b.runtime.config.locality];

                if (locality !== 0) {
                    return locality;
                }

                return a.runtime.config.name.localeCompare(b.runtime.config.name);
            });

        const chosen = ranked[0]!;
        const movedFrom =
            affinity !== undefined && affinity !== chosen.runtime.config.name
                ? affinity
                : undefined;
        const reasonParts = [
            chosen.runtime.state,
            chosen.free ? "has room" : "queued",
            chosen.cached ? "cache-warm for this session" : "no cache history",
            `wait ~${String(chosen.waitEstimateMs)} ms`,
        ];

        const selection: EndpointSelection = {
            endpoint: chosen.runtime.config.name,
            provider: providerIdFor(chosen.runtime.config.name),
            model,
            state: chosen.runtime.state,
            locality: chosen.runtime.config.locality,
            cached: chosen.cached,
            moved: movedFrom !== undefined,
            ...(movedFrom === undefined ? {} : { movedFrom }),
            free: chosen.free,
            inFlight: chosen.runtime.queue.inFlight,
            queued: chosen.runtime.queue.queued,
            waiting: chosen.waiting,
            waitEstimateMs: chosen.waitEstimateMs,
            reason: reasonParts.join(", "),
        };

        return { ok: true, selection };
    }

    /**
     * Acquire a slot on the selected endpoint, waiting in its fair per-model queue. If the endpoint becomes
     * unavailable while waiting, the request is moved to another eligible endpoint or fails with an actionable reason.
     */
    async acquire(request: AcquireRequest): Promise<EndpointLease> {
        const excluded = new Set(request.exclude ?? []);
        const personId = request.personId ?? request.sessionId ?? "anonymous";
        let lastQueueFull: Error | undefined;

        for (let attempt = 0; attempt <= this.#runtimes.size; attempt++) {
            if (request.signal?.aborted === true) {
                throw new RequestAbortedError();
            }

            const result = this.select({
                model: request.model,
                ...(request.sessionId === undefined ? {} : { sessionId: request.sessionId }),
                ...(request.personId === undefined ? {} : { personId: request.personId }),
                exclude: excluded,
            });

            if (!result.ok) {
                if (lastQueueFull !== undefined) {
                    throw new EndpointSelectionError(
                        `Every endpoint that serves model "${request.model}" is full (queue limit reached). Wait for a request to finish.`,
                        "queue_full",
                    );
                }

                throw new EndpointSelectionError(result.reason, result.code);
            }

            const selection = result.selection;
            const runtime = this.#runtimes.get(selection.endpoint)!;
            let lease: QueueLease;

            try {
                const options: QueueAcquireOptions = {
                    personId,
                    ...(request.signal === undefined ? {} : { signal: request.signal }),
                    ...(request.onWait === undefined ? {} : { onWait: request.onWait }),
                };

                lease = await runtime.queue.acquire(request.model, options);
            } catch (error) {
                if (error instanceof EndpointUnavailableError) {
                    excluded.add(selection.endpoint);
                    continue;
                }

                if (error instanceof QueueFullError) {
                    lastQueueFull = error;
                    excluded.add(selection.endpoint);
                    continue;
                }

                throw error;
            }

            if (request.sessionId !== undefined) {
                this.#rememberAffinity(request.sessionId, request.model, selection.endpoint);
            }

            let released = false;

            const release = () => {
                if (released) {
                    return;
                }

                released = true;
                lease.release();
            };

            return {
                endpoint: selection.endpoint,
                provider: selection.provider,
                model: request.model,
                selection,
                moved: selection.moved,
                ...(selection.movedFrom === undefined ? {} : { movedFrom: selection.movedFrom }),
                position: lease.position,
                waitEstimateMs: lease.waitEstimateMs,
                queuedMs: lease.queuedMs,
                release,
            };
        }

        throw new EndpointSelectionError(
            `No endpoint could be acquired for model "${request.model}".`,
            "no_endpoint",
        );
    }

    /** Record a completed request's duration and cache affinity. Never throws into a stream. */
    noteRequest(
        endpointName: string,
        _model: string,
        info: { durationMs?: number; sessionId?: string } = {},
    ): void {
        const runtime = this.#runtimes.get(endpointName);

        if (runtime === undefined) {
            return;
        }

        if (info.durationMs !== undefined) {
            runtime.queue.recordDuration(info.durationMs);
        }

        if (info.sessionId !== undefined) {
            this.#rememberAffinity(info.sessionId, _model, endpointName);
        }
    }

    /** Find the endpoint runtime that a registered provider id belongs to. */
    runtimeForProvider(providerId: string): { name: string; modelIds: string[] } | undefined {
        for (const runtime of this.#runtimes.values()) {
            if (providerIdFor(runtime.config.name) === providerId) {
                return { name: runtime.config.name, modelIds: runtimeModels(runtime) };
            }
        }

        return undefined;
    }

    #runtime(name: string): Runtime {
        const runtime = this.#runtimes.get(name);

        if (runtime === undefined) {
            throw new HttpError(404, `No endpoint named ${name}.`);
        }

        return runtime;
    }

    #statusOf(runtime: Runtime, now: number): EndpointRuntimeStatus {
        const view = runtime.queue.view();
        const config = runtime.config;
        const waitEstimateMs = view.models.reduce(
            (max, model) => Math.max(max, model.waitEstimateMs),
            0,
        );

        return {
            name: config.name,
            kind: config.kind,
            baseUrl: config.baseUrl,
            provider: providerIdFor(config.name),
            providerRegistered: runtime.providerRegistered,
            ...(runtime.providerError === undefined
                ? {}
                : { providerError: runtime.providerError }),
            locality: config.locality,
            concurrency: config.concurrency,
            timeout: config.timeout,
            models: runtimeModels(runtime),
            configuredModels: [...config.models],
            discoveredModels: [...runtime.discovered],
            ...(runtime.discoveryAt === undefined ? {} : { discoveryAt: runtime.discoveryAt }),
            ...(runtime.discoveryError === undefined
                ? {}
                : { discoveryError: runtime.discoveryError }),
            keySource: keySourceLabel(config.key),
            headers: Object.keys(config.headers),
            state: runtime.state,
            ...(runtime.reason === undefined ? {} : { reason: runtime.reason }),
            ...(runtime.checkedAt === undefined ? {} : { checkedAt: runtime.checkedAt }),
            ...(runtime.lastOkAt === undefined ? {} : { lastOkAt: runtime.lastOkAt }),
            consecutiveFailures: runtime.failures,
            ...(runtime.nextCheckAt === undefined ? {} : { nextCheckAt: runtime.nextCheckAt }),
            ...(runtime.lastProbeLatencyMs === undefined
                ? {}
                : { lastProbeLatencyMs: runtime.lastProbeLatencyMs }),
            inFlight: view.inFlight,
            queued: view.queued,
            ...(view.avgLatencyMs === undefined ? {} : { avgLatencyMs: view.avgLatencyMs }),
            waitEstimateMs,
            queues: view.models,
            ...(runtime.berth === undefined ? {} : { berth: runtime.berth }),
        };
    }

    async #probe(runtime: Runtime): Promise<void> {
        const endpoint = runtime.config;
        const started = this.#now();
        let key: string | undefined;

        try {
            key = await this.#keys.resolve(endpoint.key);
        } catch (error) {
            if (this.#current(runtime)) {
                this.#recordFailure(
                    runtime,
                    error instanceof KeyResolutionError
                        ? `key: ${error.message}`
                        : "key unavailable",
                );
            }

            return;
        }

        const headers: Record<string, string> = {
            accept: "application/json",
            ...endpoint.headers,
        };

        if (key !== undefined) {
            headers.authorization = `Bearer ${key}`;
        }

        let response: Response;

        try {
            response = await this.#fetch(joinUrl(endpoint.baseUrl, endpoint.health.path), {
                method: "GET",
                headers,
                signal: AbortSignal.timeout(endpoint.health.timeoutMs),
            });
        } catch (error) {
            if (this.#current(runtime)) {
                this.#recordFailure(runtime, safeFetchReason(error));
            }

            return;
        }

        if (!response.ok) {
            await response.body?.cancel().catch(() => {});

            if (this.#current(runtime)) {
                this.#recordFailure(runtime, `HTTP ${String(response.status)}`);
            }

            return;
        }

        let discovered: string[] | undefined;

        if (endpoint.health.path === "/models") {
            try {
                discovered = parseOpenAIModelIds(
                    JSON.parse(await limitedText(response, MAX_BODY_BYTES)),
                );
            } catch {
                if (this.#current(runtime)) {
                    runtime.discoveryError = "The endpoint's model list could not be read.";
                }
            }
        } else {
            await response.body?.cancel().catch(() => {});
        }

        if (this.#current(runtime)) {
            this.#recordSuccess(runtime, Math.max(0, this.#now() - started), discovered);
        }
    }

    #current(runtime: Runtime): boolean {
        return this.#runtimes.get(runtime.config.name) === runtime;
    }

    #recordSuccess(runtime: Runtime, latencyMs: number, discovered?: string[]): void {
        const now = this.#now();

        runtime.state = "healthy";
        runtime.reason = undefined;
        runtime.failures = 0;
        runtime.checkedAt = now;
        runtime.lastOkAt = now;
        runtime.lastProbeLatencyMs = latencyMs;
        runtime.nextCheckAt = now + runtime.config.health.intervalMs;

        if (discovered !== undefined) {
            runtime.discoveryAt = now;
            runtime.discoveryError = undefined;

            if (!sameModels(runtime.discovered, discovered)) {
                runtime.discovered = discovered;
                this.#syncProvider(runtime);
            }
        }
    }

    #recordFailure(runtime: Runtime, reason: string): void {
        const now = this.#now();

        runtime.failures++;
        runtime.checkedAt = now;
        runtime.reason = reason;
        const unavailable = runtime.failures >= runtime.config.health.failures;
        const wasUnavailable = runtime.state === "unavailable";

        runtime.state = unavailable ? "unavailable" : "degraded";
        runtime.nextCheckAt =
            now +
            healthDelayMs(
                runtime.failures,
                runtime.config.health.intervalMs,
                runtime.config.health.backoffMaxMs,
            );

        if (unavailable && !wasUnavailable) {
            const moved = runtime.queue.drain(reason);

            if (moved > 0) {
                this.#log(
                    `Endpoint ${runtime.config.name} left rotation (${reason}); ${String(moved)} queued request(s) moved.`,
                );
            }
        }
    }

    #schedule(runtime: Runtime, delayMs: number): void {
        if (!this.#started || runtime.timer !== undefined || !this.#current(runtime)) {
            return;
        }

        const timer = setTimeout(
            () => {
                runtime.timer = undefined;

                if (!this.#started || !this.#current(runtime)) {
                    return;
                }

                void this.probeEndpoint(runtime.config.name)
                    .catch(() => {})
                    .finally(() => {
                        if (!this.#started || !this.#current(runtime)) {
                            return;
                        }

                        const next =
                            runtime.nextCheckAt === undefined
                                ? runtime.config.health.intervalMs
                                : Math.max(0, runtime.nextCheckAt - this.#now());

                        this.#schedule(runtime, next);
                    });
            },
            Math.max(0, delayMs),
        );

        timer.unref();
        runtime.timer = timer;
    }

    #registerAll(): void {
        for (const runtime of this.#runtimes.values()) {
            this.#syncProvider(runtime);
        }
    }

    #syncProvider(runtime: Runtime): void {
        const models = this.#models;

        if (models === undefined) {
            return;
        }

        const providerId = providerIdFor(runtime.config.name);

        if (!this.#registered.has(providerId) && models.getProvider(providerId) !== undefined) {
            runtime.providerRegistered = false;
            runtime.providerError = `Provider ${providerId} already exists in HADAL; choose another endpoint name.`;

            return;
        }

        const config: ProviderConfig = {
            name: `Endpoint: ${runtime.config.name}`,
            baseUrl: runtime.config.baseUrl,
            api: "openai-completions",
            apiKey: piApiKeySpec(runtime.config.key),
            ...(Object.keys(runtime.config.headers).length === 0
                ? {}
                : { headers: { ...runtime.config.headers } }),
            models: runtimeModels(runtime).map((id) => ({
                id,
                name: id,
                reasoning: false,
                input: ["text"] as ("text" | "image")[],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 128_000,
                maxTokens: 16_384,
            })),
        };

        try {
            models.registerProvider(providerId, config);
            this.#registered.add(providerId);
            runtime.providerRegistered = true;
            runtime.providerError = undefined;
            this.#onModelsChanged();
        } catch (error) {
            runtime.providerRegistered = this.#registered.has(providerId);
            runtime.providerError = `HADAL refused the endpoint provider: ${safeErrorLine(error)}`;
        }
    }

    #unregisterAll(): void {
        const models = this.#models;

        for (const providerId of [...this.#registered]) {
            if (models !== undefined) {
                try {
                    models.unregisterProvider(providerId);
                } catch {
                    // Gone with a closed runtime.
                }
            }
        }

        if (this.#registered.size > 0) {
            this.#registered.clear();
            this.#onModelsChanged();
        }

        for (const runtime of this.#runtimes.values()) {
            runtime.providerRegistered = false;
        }
    }

    #clearRuntimes(): void {
        for (const runtime of this.#runtimes.values()) {
            if (runtime.timer !== undefined) {
                clearTimeout(runtime.timer);
                runtime.timer = undefined;
            }

            runtime.queue.drain("Endpoint registry reconfigured.");
        }

        this.#unregisterAll();
        this.#runtimes.clear();
        this.#probing.clear();
    }

    #affinityKey(sessionId: string, model: string): string {
        return `${sessionId}\n${model}`;
    }

    #affinityFor(sessionId: string, model: string): string | undefined {
        const key = this.#affinityKey(sessionId, model);
        const entry = this.#affinity.get(key);

        if (entry === undefined) {
            return undefined;
        }

        if (this.#now() - entry.at >= AFFINITY_TTL_MS) {
            this.#affinity.delete(key);

            return undefined;
        }

        return entry.endpoint;
    }

    #rememberAffinity(sessionId: string, model: string, endpoint: string): void {
        const key = this.#affinityKey(sessionId, model);

        if (this.#affinity.has(key)) {
            this.#affinity.delete(key);
        }

        this.#affinity.set(key, { endpoint, at: this.#now() });

        while (this.#affinity.size > MAX_AFFINITY_ENTRIES) {
            const first = this.#affinity.keys().next().value;

            if (first === undefined) {
                break;
            }

            this.#affinity.delete(first);
        }
    }
}

export type { QueueWaitInfo };
