/**
 * Strict reading of `<data folder>/endpoints.json`. Unknown fields, duplicate names, bad URLs, bad key references,
 * out-of-range limits, and invalid locality values are refused with a field path and no quoted value, so a config
 * error can never echo a secret. A missing file is an empty registry; an unreadable or malformed file is an error.
 */
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
    DEFAULT_ENDPOINT_TIMEOUT_MS,
    DEFAULT_HEALTH_BACKOFF_MAX_MS,
    DEFAULT_HEALTH_FAILURES,
    DEFAULT_HEALTH_INTERVAL_MS,
    DEFAULT_HEALTH_PATH,
    DEFAULT_HEALTH_TIMEOUT_MS,
    ENDPOINT_KINDS,
    ENDPOINT_LOCALITIES,
    ENDPOINTS_SCHEMA_VERSION,
    type EndpointConfig,
    type EndpointHealthConfig,
    type EndpointHealthState,
    type EndpointKey,
    type EndpointKind,
    type EndpointLocality,
    type EndpointsConfig,
    MAX_COMMAND,
    MAX_ENDPOINTS,
    MAX_ENV_NAME,
    MAX_HEADERS,
    MAX_HEADER_VALUE,
    MAX_MODELS,
    MAX_MODEL_ID,
    MAX_URL,
} from "./types.ts";

/** A strict config failure; the message names the field and never quotes a configured secret. */
export class EndpointsConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "EndpointsConfigError";
    }
}

export type EndpointConfigSummary = {
    name: string;
    kind: EndpointKind;
    baseUrl: string;
    locality: EndpointLocality;
    concurrency: number;
    timeout: number;
    models: string[];
    headers: string[];
    key: { kind: EndpointKey["kind"]; env?: string };
    keySource: string;
    health: EndpointHealthConfig;
};

const NAME = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const FORBIDDEN_HEADERS = new Set([
    "authorization",
    "host",
    "content-length",
    "transfer-encoding",
    "connection",
]);

/** The endpoints config path in a data folder. */
export function endpointsFilePath(dataDir: string): string {
    return join(dataDir, "endpoints.json");
}

function fail(path: string, message: string): never {
    throw new EndpointsConfigError(`${path} ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[], path: string): void {
    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            fail(`${path}.${key}`, "is not a known field.");
        }
    }
}

function parseKey(value: unknown, path: string): EndpointKey {
    if (value === "none") {
        return { kind: "none" };
    }

    if (!isRecord(value)) {
        fail(`${path}`, 'must be "none" or an object with env and/or command.');
    }

    onlyKeys(value, ["env", "command"], path);
    const env = value.env;
    const command = value.command;

    if (env === undefined && command === undefined) {
        fail(path, "must name env, command, or both.");
    }

    let checkedEnv: string | undefined;
    let checkedCommand: string | undefined;

    if (env !== undefined) {
        if (typeof env !== "string" || !ENV_NAME.test(env)) {
            fail(
                `${path}.env`,
                "must be an environment variable name (letters, digits, underscore).",
            );
        }

        if (env.length > MAX_ENV_NAME) {
            fail(`${path}.env`, "is too long.");
        }

        checkedEnv = env;
    }

    if (command !== undefined) {
        if (typeof command !== "string" || command.trim() === "") {
            fail(`${path}.command`, "must be a non-empty command line.");
        }

        const trimmed = command.trim();

        if (trimmed.length > MAX_COMMAND || /[\r\n\0]/.test(trimmed)) {
            fail(`${path}.command`, "is too long or contains a line break or NUL.");
        }

        checkedCommand = trimmed;
    }

    if (checkedEnv !== undefined && checkedCommand !== undefined) {
        return { kind: "env-or-command", env: checkedEnv, command: checkedCommand };
    }

    return checkedEnv !== undefined
        ? { kind: "env", env: checkedEnv }
        : { kind: "command", command: checkedCommand! };
}

function parseHeaders(value: unknown, path: string): Record<string, string> {
    if (value === undefined) {
        return {};
    }

    if (!isRecord(value)) {
        fail(path, "must be an object of header names to values.");
    }

    const entries = Object.entries(value);

    if (entries.length > MAX_HEADERS) {
        fail(path, `must have at most ${String(MAX_HEADERS)} headers.`);
    }

    const headers: Record<string, string> = {};

    for (const [name, raw] of entries) {
        if (!HEADER_NAME.test(name) || FORBIDDEN_HEADERS.has(name.toLowerCase())) {
            fail(`${path}.${name}`, "is not an allowed header name.");
        }

        if (typeof raw !== "string" || raw.length > MAX_HEADER_VALUE || /[\r\n\0]/.test(raw)) {
            fail(`${path}.${name}`, "must be a text value without line breaks.");
        }

        headers[name] = raw;
    }

    return headers;
}

function parseModels(value: unknown, path: string): string[] {
    if (value === undefined) {
        return [];
    }

    if (!Array.isArray(value)) {
        fail(path, "must be a list of model ids.");
    }

    if (value.length > MAX_MODELS) {
        fail(path, `must have at most ${String(MAX_MODELS)} models.`);
    }

    const seen = new Set<string>();

    for (const raw of value) {
        if (
            typeof raw !== "string" ||
            raw.trim() === "" ||
            raw.trim().length > MAX_MODEL_ID ||
            /[\r\n\0]/.test(raw)
        ) {
            fail(path, `each model id must be 1 to ${String(MAX_MODEL_ID)} characters of text.`);
        }

        seen.add(raw.trim());
    }

    return [...seen];
}

function parseHealth(value: unknown, path: string): EndpointHealthConfig {
    if (value === undefined) {
        return {
            intervalMs: DEFAULT_HEALTH_INTERVAL_MS,
            timeoutMs: DEFAULT_HEALTH_TIMEOUT_MS,
            path: DEFAULT_HEALTH_PATH,
            failures: DEFAULT_HEALTH_FAILURES,
            backoffMaxMs: DEFAULT_HEALTH_BACKOFF_MAX_MS,
        };
    }

    if (!isRecord(value)) {
        fail(path, "must be an object.");
    }

    onlyKeys(value, ["intervalMs", "timeoutMs", "path", "failures", "backoffMaxMs"], path);

    const int = (name: string, min: number, max: number, fallback: number): number => {
        const raw = value[name];

        if (raw === undefined) {
            return fallback;
        }

        if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < min || raw > max) {
            fail(
                `${path}.${name}`,
                `must be a whole number from ${String(min)} to ${String(max)}.`,
            );
        }

        return raw;
    };

    const intervalMs = int("intervalMs", 100, 3_600_000, DEFAULT_HEALTH_INTERVAL_MS);
    const timeoutMs = int("timeoutMs", 50, 120_000, DEFAULT_HEALTH_TIMEOUT_MS);
    const failures = int("failures", 1, 100, DEFAULT_HEALTH_FAILURES);
    const backoffMaxMs = int("backoffMaxMs", 100, 86_400_000, DEFAULT_HEALTH_BACKOFF_MAX_MS);
    const rawPath = value.path;
    let healthPath = DEFAULT_HEALTH_PATH;

    if (rawPath !== undefined) {
        if (
            typeof rawPath !== "string" ||
            rawPath.length > 200 ||
            !HEALTH_PATH.test(rawPath) ||
            rawPath.includes("//") ||
            rawPath.split("/").includes("..")
        ) {
            fail(`${path}.path`, "must be a simple absolute path such as /models.");
        }

        healthPath = rawPath;
    }

    return { intervalMs, timeoutMs, path: healthPath, failures, backoffMaxMs };
}

function parseBaseUrl(value: unknown, path: string): string {
    if (typeof value !== "string" || value.trim() === "") {
        fail(path, "must be an http(s) URL.");
    }

    const raw = value.trim();

    if (raw.length > MAX_URL) {
        fail(path, "is too long.");
    }

    let url: URL;

    try {
        url = new URL(raw);
    } catch {
        fail(path, "must be a full http(s) URL.");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        fail(path, "must start with http:// or https://.");
    }

    if (url.username !== "" || url.password !== "") {
        fail(path, "must not include a user name or password.");
    }

    if (url.search !== "" || url.hash !== "") {
        fail(path, "must not include a query or fragment.");
    }

    if (url.hostname === "") {
        fail(path, "must include a host.");
    }

    return url.toString().replace(/\/+$/, "");
}

function parseEndpoint(value: unknown, path: string): EndpointConfig {
    if (!isRecord(value)) {
        fail(path, "must be an object.");
    }

    onlyKeys(
        value,
        [
            "name",
            "kind",
            "baseUrl",
            "key",
            "models",
            "headers",
            "concurrency",
            "locality",
            "timeout",
            "health",
        ],
        path,
    );

    const name = value.name;

    if (typeof name !== "string" || !NAME.test(name)) {
        fail(
            `${path}.name`,
            "must be lower-case letters, digits, dot, underscore or dash (at most 48).",
        );
    }

    let kind: EndpointKind = "openai";

    if (value.kind !== undefined) {
        if (
            typeof value.kind !== "string" ||
            !ENDPOINT_KINDS.includes(value.kind as EndpointKind)
        ) {
            fail(`${path}.kind`, 'must be "openai" or "berth".');
        }

        kind = value.kind as EndpointKind;
    }

    const baseUrl = parseBaseUrl(value.baseUrl, `${path}.baseUrl`);

    if (value.key === undefined) {
        fail(`${path}.key`, 'is required; use "none" or an object with env and/or command.');
    }

    const key = parseKey(value.key, `${path}.key`);
    const models = parseModels(value.models, `${path}.models`);
    const headers = parseHeaders(value.headers, `${path}.headers`);
    const concurrency = value.concurrency;

    if (
        typeof concurrency !== "number" ||
        !Number.isSafeInteger(concurrency) ||
        concurrency < 1 ||
        concurrency > 64
    ) {
        fail(`${path}.concurrency`, "must be a whole number from 1 to 64.");
    }

    const locality = value.locality;

    if (
        typeof locality !== "string" ||
        !ENDPOINT_LOCALITIES.includes(locality as EndpointLocality)
    ) {
        fail(`${path}.locality`, 'must be "loopback", "lan", "tailnet", or "cloud".');
    }

    let timeout = DEFAULT_ENDPOINT_TIMEOUT_MS;

    if (value.timeout !== undefined) {
        if (
            typeof value.timeout !== "number" ||
            !Number.isSafeInteger(value.timeout) ||
            value.timeout < 100 ||
            value.timeout > 600_000
        ) {
            fail(`${path}.timeout`, "must be a whole number of milliseconds from 100 to 600000.");
        }

        timeout = value.timeout;
    }

    const health = parseHealth(value.health, `${path}.health`);

    return {
        name,
        kind,
        baseUrl,
        key,
        models,
        headers,
        concurrency,
        locality: locality as EndpointLocality,
        timeout,
        health,
    };
}

/** Parse an endpoints config value strictly. */
export function parseEndpointsConfig(value: unknown): EndpointsConfig {
    if (!isRecord(value)) {
        fail("endpoints.json", "must be an object.");
    }

    onlyKeys(value, ["schemaVersion", "endpoints"], "endpoints.json");

    if (value.schemaVersion !== ENDPOINTS_SCHEMA_VERSION) {
        fail("endpoints.json.schemaVersion", `must be ${String(ENDPOINTS_SCHEMA_VERSION)}.`);
    }

    if (!Array.isArray(value.endpoints)) {
        fail("endpoints.json.endpoints", "must be a list.");
    }

    if (value.endpoints.length > MAX_ENDPOINTS) {
        fail("endpoints.json.endpoints", `must have at most ${String(MAX_ENDPOINTS)} entries.`);
    }

    const endpoints: EndpointConfig[] = [];
    const names = new Set<string>();

    value.endpoints.forEach((entry, index) => {
        const path = `endpoints.json.endpoints[${String(index)}]`;
        const endpoint = parseEndpoint(entry, path);

        if (names.has(endpoint.name)) {
            fail(`${path}.name`, "is a duplicate endpoint name.");
        }

        names.add(endpoint.name);
        endpoints.push(endpoint);
    });

    return { schemaVersion: ENDPOINTS_SCHEMA_VERSION, endpoints };
}

/** Read and parse `<data folder>/endpoints.json`. A missing file is an empty registry. */
export function loadEndpointsConfigFile(file: string): EndpointsConfig {
    let raw: string;

    try {
        raw = readFileSync(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return { schemaVersion: ENDPOINTS_SCHEMA_VERSION, endpoints: [] };
        }

        throw new EndpointsConfigError(`Could not read ${basename(file)}: filesystem error.`);
    }

    const text = raw.replace(/^\uFEFF/, "");

    if (text.trim() === "") {
        throw new EndpointsConfigError(`${basename(file)} is empty.`);
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch {
        throw new EndpointsConfigError(`${basename(file)} is not valid JSON.`);
    }

    return parseEndpointsConfig(parsed);
}

/** Read `<data folder>/endpoints.json`. */
export function loadEndpointsConfig(dataDir: string): EndpointsConfig {
    return loadEndpointsConfigFile(endpointsFilePath(dataDir));
}

/** A safe summary for status, routes, and CLI: never a command, header value, or resolved key. */
export function endpointSummary(endpoint: EndpointConfig): EndpointConfigSummary {
    const key: EndpointConfigSummary["key"] = { kind: endpoint.key.kind };

    if (endpoint.key.kind === "env" || endpoint.key.kind === "env-or-command") {
        key.env = endpoint.key.env;
    }

    return {
        name: endpoint.name,
        kind: endpoint.kind,
        baseUrl: endpoint.baseUrl,
        locality: endpoint.locality,
        concurrency: endpoint.concurrency,
        timeout: endpoint.timeout,
        models: [...endpoint.models],
        headers: Object.keys(endpoint.headers),
        key,
        keySource: keySourceLabel(endpoint.key),
        health: { ...endpoint.health },
    };
}

/** A short, safe description of where an endpoint's key comes from. */
export function keySourceLabel(key: EndpointKey): string {
    switch (key.kind) {
        case "none":
            return "none";
        case "env":
            return `env:${key.env}`;
        case "command":
            return "command";
        case "env-or-command":
            return `env:${key.env}+command`;
    }
}

export type { EndpointHealthState };
