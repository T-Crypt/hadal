/**
 * Shared shapes for the lightweight endpoint registry (`docs/endpoints.md`). An endpoint is an OpenAI-compatible base
 * URL, a key reference resolved at request time, an optional model list, headers, a concurrency limit, a declared
 * locality, a request timeout, and health options. No resolved secret is part of any stored or reported shape.
 */

export const ENDPOINTS_SCHEMA_VERSION = 1;

export const ENDPOINT_LOCALITIES = ["loopback", "lan", "tailnet", "cloud"] as const;

export type EndpointLocality = (typeof ENDPOINT_LOCALITIES)[number];

export const ENDPOINT_KINDS = ["openai", "berth"] as const;

export type EndpointKind = (typeof ENDPOINT_KINDS)[number];

export type EndpointHealthState = "healthy" | "degraded" | "unavailable";

/**
 * How an endpoint's key is found at request time. `none` sends no key; `env` reads an environment variable; `command`
 * runs a command and uses its trimmed first line; `env-or-command` tries the variable first and runs the command when
 * it is unset. The command's output is a secret and never appears in errors, logs, or status.
 */
export type EndpointKey =
    | { kind: "none" }
    | { kind: "env"; env: string }
    | { kind: "command"; command: string }
    | { kind: "env-or-command"; env: string; command: string };

export interface EndpointHealthConfig {
    /** Time between successful probes. */
    intervalMs: number;
    /** One probe's total timeout. */
    timeoutMs: number;
    /** Path appended to baseUrl for the health probe (default `/models`). */
    path: string;
    /** Consecutive failed probes before the endpoint leaves rotation. */
    failures: number;
    /** Largest delay between failed probes while backing off. */
    backoffMaxMs: number;
}

export interface EndpointConfig {
    name: string;
    kind: EndpointKind;
    baseUrl: string;
    key: EndpointKey;
    models: string[];
    headers: Record<string, string>;
    concurrency: number;
    locality: EndpointLocality;
    timeout: number;
    health: EndpointHealthConfig;
}

export interface EndpointsConfig {
    schemaVersion: typeof ENDPOINTS_SCHEMA_VERSION;
    endpoints: EndpointConfig[];
}

export const DEFAULT_ENDPOINT_TIMEOUT_MS = 60_000;
export const DEFAULT_HEALTH_INTERVAL_MS = 15_000;
export const DEFAULT_HEALTH_TIMEOUT_MS = 3_000;
export const DEFAULT_HEALTH_PATH = "/models";
export const DEFAULT_HEALTH_FAILURES = 3;
export const DEFAULT_HEALTH_BACKOFF_MAX_MS = 300_000;
export const DISCOVERY_TIMEOUT_MAX_MS = 10_000;
export const MAX_ENDPOINTS = 64;
export const MAX_MODELS = 500;
export const MAX_HEADERS = 32;
export const MAX_MODEL_ID = 200;
export const MAX_URL = 2000;
export const MAX_COMMAND = 1000;
export const MAX_ENV_NAME = 128;
export const MAX_HEADER_VALUE = 2000;
export const MAX_KEY_BYTES = 4096;
export const MAX_BODY_BYTES = 2_000_000;
export const MAX_QUEUE_WAITERS = 512;
export const MAX_AFFINITY_ENTRIES = 1000;
export const AFFINITY_TTL_MS = 30 * 60_000;
export const DEFAULT_SERVICE_MS = 10_000;
export const KEY_CACHE_TTL_MS = 30_000;
export const KEY_CACHE_MAX_ENTRIES = 64;
export const KEY_COMMAND_TIMEOUT_MS = 5_000;
