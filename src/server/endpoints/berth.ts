/**
 * Berth delegation. Berth is a Go GPU lease broker; its stable read-only CLI is `berth status --format json`, its
 * gateway is an OpenAI-compatible HTTP server on loopback `127.0.0.1:9799/v1`, and `berth key` prints the node key
 * (creating it on first use, mode 600). This adapter reads a bounded, safe subset of that status document and never
 * starts, stops, drains, or loads an engine. Key output goes through KeyResolver and is never echoed.
 */
import { runProcess, type CommandOutput } from "./command.ts";
import {
    DEFAULT_ENDPOINT_TIMEOUT_MS,
    DEFAULT_HEALTH_BACKOFF_MAX_MS,
    DEFAULT_HEALTH_FAILURES,
    DEFAULT_HEALTH_INTERVAL_MS,
    DEFAULT_HEALTH_PATH,
    DEFAULT_HEALTH_TIMEOUT_MS,
    type EndpointConfig,
} from "./types.ts";

/** The Berth gateway's documented loopback base URL. */
export const BERTH_GATEWAY_BASE_URL = "http://127.0.0.1:9799/v1";

/** The Berth CLI command that prints the node key at request time. */
export const BERTH_KEY_COMMAND = "berth key";

/** The Berth CLI read-only status arguments (verified in internal/cli/status.go and internal/proto/proto.go). */
export const BERTH_STATUS_ARGS = ["status", "--format", "json"] as const;

const BERTH_STATUS_TIMEOUT_MS = 3_000;
const BERTH_STATUS_MAX_BYTES = 512_000;
const MAX_LIST = 64;

export type BerthLeaseStatus = {
    card?: string;
    id: string;
    engine: string;
    group?: string;
    priority?: string;
    state: string;
    usedBytes?: number;
    needsBytes?: number;
    position?: number;
    estimateStartSeconds?: number;
    ageSeconds?: number;
};

export type BerthEngineStatus = {
    name: string;
    type?: string;
    up: boolean;
    state?: string;
    models?: string[];
    queue?: number;
};

export type BerthCardStatus = {
    card?: string;
    index: number;
    name?: string;
    usedBytes?: number;
    totalBytes?: number;
    freeBytes?: number;
};

export type BerthStatusAvailable = {
    available: true;
    checkedAt: number;
    version?: string;
    api?: number;
    cards: BerthCardStatus[];
    leases: BerthLeaseStatus[];
    waiting: BerthLeaseStatus[];
    engines: BerthEngineStatus[];
};

export type BerthStatusUnavailable = {
    available: false;
    checkedAt: number;
    error: string;
};

export type BerthStatusResult = BerthStatusAvailable | BerthStatusUnavailable;

export type BerthStatusRunner = (options: {
    timeoutMs: number;
    maxBytes: number;
}) => Promise<CommandOutput>;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown, max = 200): string | undefined {
    return typeof value === "string" &&
        value !== "" &&
        value.length <= max &&
        !/[\r\n\0]/.test(value)
        ? value
        : undefined;
}

function count(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function leaseOf(raw: unknown): BerthLeaseStatus | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const id = text(raw.id, 200);
    const engine = text(raw.engine, 200);
    const state = text(raw.state, 40);

    if (id === undefined || engine === undefined || state === undefined) {
        return undefined;
    }

    const out: BerthLeaseStatus = { id, engine, state };
    const card = text(raw.card, 40);
    const group = text(raw.group, 200);
    const priority = text(raw.priority, 40);
    const used = count(raw.used);
    const needs = count(raw.needs);
    const position = count(raw.position);
    const estimate = count(raw.estimate_start_s);
    const age = count(raw.age_seconds);

    if (card !== undefined) {
        out.card = card;
    }

    if (group !== undefined) {
        out.group = group;
    }

    if (priority !== undefined) {
        out.priority = priority;
    }

    if (used !== undefined) {
        out.usedBytes = used;
    }

    if (needs !== undefined) {
        out.needsBytes = needs;
    }

    if (position !== undefined && position >= 1) {
        out.position = position;
    }

    if (estimate !== undefined) {
        out.estimateStartSeconds = estimate;
    }

    if (age !== undefined) {
        out.ageSeconds = age;
    }

    return out;
}

function leasesOf(raw: unknown): BerthLeaseStatus[] {
    if (!Array.isArray(raw)) {
        return [];
    }

    const out: BerthLeaseStatus[] = [];

    for (const entry of raw.slice(0, MAX_LIST)) {
        const lease = leaseOf(entry);

        if (lease !== undefined) {
            out.push(lease);
        }
    }

    return out;
}

function engineOf(raw: unknown): BerthEngineStatus | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const name = text(raw.name, 100);

    if (name === undefined || typeof raw.up !== "boolean") {
        return undefined;
    }

    const out: BerthEngineStatus = { name, up: raw.up };
    const type = text(raw.type, 60);
    const state = text(raw.state, 40);

    if (type !== undefined) {
        out.type = type;
    }

    if (state !== undefined) {
        out.state = state;
    }

    if (Array.isArray(raw.models)) {
        const models: string[] = [];

        for (const model of raw.models.slice(0, 100)) {
            const modelName = isRecord(model) ? text(model.name, 200) : text(model, 200);

            if (modelName !== undefined) {
                models.push(modelName);
            }
        }

        if (models.length > 0) {
            out.models = models;
        }
    }

    const metrics = isRecord(raw.metrics) ? raw.metrics : undefined;
    const processing = metrics === undefined ? undefined : count(metrics.processing);
    const waiting = metrics === undefined ? undefined : count(metrics.waiting);
    const queue =
        processing === undefined && waiting === undefined
            ? undefined
            : (processing ?? 0) + (waiting ?? 0);

    if (queue !== undefined) {
        out.queue = queue;
    }

    return out;
}

function enginesOf(raw: unknown): BerthEngineStatus[] {
    if (!Array.isArray(raw)) {
        return [];
    }

    const out: BerthEngineStatus[] = [];

    for (const entry of raw.slice(0, MAX_LIST)) {
        const engine = engineOf(entry);

        if (engine !== undefined) {
            out.push(engine);
        }
    }

    return out;
}

function cardOf(raw: unknown): BerthCardStatus | undefined {
    if (!isRecord(raw)) {
        return undefined;
    }

    const index = count(raw.index);

    if (index === undefined) {
        return undefined;
    }

    const out: BerthCardStatus = { index };
    const card = text(raw.card, 40);
    const name = text(raw.name, 100);
    const used = count(raw.used);
    const total = count(raw.total);
    const free = count(raw.free);

    if (card !== undefined) {
        out.card = card;
    }

    if (name !== undefined) {
        out.name = name;
    }

    if (used !== undefined) {
        out.usedBytes = used;
    }

    if (total !== undefined) {
        out.totalBytes = total;
    }

    if (free !== undefined) {
        out.freeBytes = free;
    }

    return out;
}

function cardsOf(raw: unknown): BerthCardStatus[] {
    if (!Array.isArray(raw)) {
        return [];
    }

    const out: BerthCardStatus[] = [];

    for (const entry of raw.slice(0, 16)) {
        const card = cardOf(entry);

        if (card !== undefined) {
            out.push(card);
        }
    }

    return out;
}

/** Parse a `berth status --format json` document into a bounded, safe subset. */
export function parseBerthStatus(value: unknown, checkedAt: number): BerthStatusAvailable {
    if (!isRecord(value)) {
        throw new Error("Berth status is not a JSON object.");
    }

    if (
        !("api" in value) &&
        !("version" in value) &&
        !("gpus" in value) &&
        !("leases" in value) &&
        !("waiting" in value) &&
        !("engines" in value)
    ) {
        throw new Error("Berth status has no known fields.");
    }

    const out: BerthStatusAvailable = {
        available: true,
        checkedAt,
        cards: cardsOf(value.gpus),
        leases: leasesOf(value.leases),
        waiting: leasesOf(value.waiting),
        engines: enginesOf(value.engines),
    };
    const version = text(value.version, 60);
    const api = count(value.api);

    if (version !== undefined) {
        out.version = version;
    }

    if (api !== undefined) {
        out.api = api;
    }

    return out;
}

/** Whether a base URL names the documented Berth gateway port on loopback. */
export function isBerthGatewayUrl(baseUrl: string): boolean {
    try {
        const url = new URL(baseUrl);
        const loopback =
            url.hostname === "127.0.0.1" ||
            url.hostname === "localhost" ||
            url.hostname === "[::1]" ||
            url.hostname === "::1";

        return (
            (url.protocol === "http:" || url.protocol === "https:") &&
            loopback &&
            url.port === "9799"
        );
    } catch {
        return false;
    }
}

/** A ready Berth endpoint configuration entry for `endpoints.json`, without any resolved key. */
export function berthEndpointPreset(name = "berth"): EndpointConfig {
    return {
        name,
        kind: "berth",
        baseUrl: BERTH_GATEWAY_BASE_URL,
        key: { kind: "command", command: BERTH_KEY_COMMAND },
        models: [],
        headers: {},
        concurrency: 1,
        locality: "loopback",
        timeout: DEFAULT_ENDPOINT_TIMEOUT_MS,
        health: {
            intervalMs: DEFAULT_HEALTH_INTERVAL_MS,
            timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
            path: DEFAULT_HEALTH_PATH,
            failures: DEFAULT_HEALTH_FAILURES,
            backoffMaxMs: DEFAULT_HEALTH_BACKOFF_MAX_MS,
        },
    };
}

/** Runs `berth status --format json` and parses it; failures carry a fixed reason, never raw output. */
export class BerthAdapter {
    readonly #runStatus: BerthStatusRunner;
    readonly #now: () => number;
    readonly #timeoutMs: number;
    readonly #maxBytes: number;

    constructor(
        options: {
            runStatus?: BerthStatusRunner;
            now?: () => number;
            timeoutMs?: number;
            maxBytes?: number;
        } = {},
    ) {
        this.#runStatus =
            options.runStatus ?? ((opts) => runProcess("berth", BERTH_STATUS_ARGS, opts));
        this.#now = options.now ?? Date.now;
        this.#timeoutMs = options.timeoutMs ?? BERTH_STATUS_TIMEOUT_MS;
        this.#maxBytes = options.maxBytes ?? BERTH_STATUS_MAX_BYTES;
    }

    /** Read Berth state without changing anything. Never spawns, stops, or loads a model. */
    async status(): Promise<BerthStatusResult> {
        const checkedAt = this.#now();

        try {
            const output = await this.#runStatus({
                timeoutMs: this.#timeoutMs,
                maxBytes: this.#maxBytes,
            });

            if (output.timedOut) {
                return { available: false, checkedAt, error: "Berth status timed out." };
            }

            if (output.overflow) {
                return { available: false, checkedAt, error: "Berth status output was too large." };
            }

            if (output.spawnError === "failed" || output.code !== 0) {
                return {
                    available: false,
                    checkedAt,
                    error: `Berth status failed${output.code === null ? "." : ` (exit code ${String(output.code)}).`}`,
                };
            }

            let parsed: unknown;

            try {
                parsed = JSON.parse(output.stdout);
            } catch {
                return { available: false, checkedAt, error: "Berth status output was not JSON." };
            }

            return parseBerthStatus(parsed, checkedAt);
        } catch {
            return { available: false, checkedAt, error: "Berth status could not be read." };
        }
    }
}
