// Endpoint registry: strict config, key resolution and masking, discovery and health transitions, fair per-model
// queues and wait estimates, failed endpoint removal with queued work migration, cache preference, Berth and
// ModelHelm adapters, provider registration, owner-only routes, and CLI JSON.
import { type App, cleanUp, echo, openApp, owner, root, scriptedModel } from "./helpers.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type Model,
} from "@earendil-works/pi-ai";
import { createHandler } from "../src/server/http.ts";
import {
    BerthAdapter,
    berthEndpointPreset,
    isBerthGatewayUrl,
    parseBerthStatus,
} from "../src/server/endpoints/berth.ts";
import { runShellCommand, type CommandOutput } from "../src/server/endpoints/command.ts";
import {
    endpointSummary,
    EndpointsConfigError,
    loadEndpointsConfigFile,
    parseEndpointsConfig,
} from "../src/server/endpoints/config.ts";
import { installEndpointLane, type StreamSimpleModel } from "../src/server/endpoints/lane.ts";
import {
    MODELHELM_CONTRACT,
    UnconfiguredModelHelmAdapter,
} from "../src/server/endpoints/modelhelm.ts";
import { EndpointQueue } from "../src/server/endpoints/queue.ts";
import {
    EndpointRegistry,
    EndpointSelectionError,
    healthDelayMs,
    piApiKeySpec,
    providerIdFor,
} from "../src/server/endpoints/registry.ts";
import {
    KeyResolutionError,
    KeyResolver,
    parseOpenAIModelIds,
} from "../src/server/endpoints/secrets.ts";
import { ENDPOINTS_SCHEMA_VERSION, type EndpointConfig } from "../src/server/endpoints/types.ts";

const BIN = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));

type Handler = (request: IncomingMessage, response: ServerResponse, body: string) => void;

async function mockServer(handler: Handler): Promise<{
    baseUrl: string;
    requests: {
        method: string;
        url: string;
        headers: Record<string, string | string[] | undefined>;
    }[];
    close: () => Promise<void>;
    setHandler: (next: Handler) => void;
}> {
    let current = handler;
    const requests: {
        method: string;
        url: string;
        headers: Record<string, string | string[] | undefined>;
    }[] = [];
    const server = createServer((request, response) => {
        let body = "";

        request.on("data", (chunk) => {
            body += String(chunk);
        });
        request.on("end", () => {
            requests.push({
                method: request.method ?? "GET",
                url: request.url ?? "/",
                headers: { ...request.headers },
            });
            current(request, response, body);
        });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };

    return {
        baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
        requests,
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
        setHandler: (next) => {
            current = next;
        },
    };
}

function modelsReply(response: ServerResponse, ids: string[]): void {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
        JSON.stringify({ object: "list", data: ids.map((id) => ({ id, object: "model" })) }),
    );
}

function baseEndpoint(
    overrides: Partial<EndpointConfig> & { name: string; baseUrl: string },
): EndpointConfig {
    return {
        kind: "openai",
        key: { kind: "none" },
        models: [],
        headers: {},
        concurrency: 1,
        locality: "loopback",
        timeout: 5000,
        health: {
            intervalMs: 1000,
            timeoutMs: 500,
            path: "/models",
            failures: 2,
            backoffMaxMs: 4000,
        },
        ...overrides,
    };
}

function registryOf(
    endpoints: EndpointConfig[],
    options: Partial<ConstructorParameters<typeof EndpointRegistry>[0]> = {},
) {
    const registry = new EndpointRegistry(options);

    registry.configure({ schemaVersion: ENDPOINTS_SCHEMA_VERSION, endpoints });

    return registry;
}

function runCli(
    args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, "endpoints", ...args], {
            env: { ...process.env, NO_COLOR: "1" },
        });
        let stdout = "";
        let stderr = "";

        child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
        child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
}

// ─── Strict config and safe summaries ───────────────────────────────────────

test("strict config accepts the full schema, fills defaults, and writes safe summaries", () => {
    const config = parseEndpointsConfig({
        schemaVersion: 1,
        endpoints: [
            {
                name: "berth",
                kind: "berth",
                baseUrl: "http://127.0.0.1:9799/v1/",
                key: { env: "BERTH_KEY", command: "berth key --secret-arg" },
                models: ["qwen", "qwen"],
                headers: { "X-Team": "lab-secret" },
                concurrency: 2,
                locality: "loopback",
                timeout: 12000,
                health: {
                    intervalMs: 500,
                    timeoutMs: 120,
                    path: "/models",
                    failures: 4,
                    backoffMaxMs: 9000,
                },
            },
            {
                name: "local",
                baseUrl: "http://127.0.0.1:8080/v1",
                key: "none",
                concurrency: 1,
                locality: "lan",
            },
        ],
    });

    assert.equal(config.schemaVersion, 1);
    assert.equal(config.endpoints.length, 2);
    assert.equal(config.endpoints[0]!.baseUrl, "http://127.0.0.1:9799/v1");
    assert.deepEqual(config.endpoints[0]!.models, ["qwen"]);
    assert.equal(config.endpoints[0]!.key.kind, "env-or-command");
    assert.equal(config.endpoints[1]!.timeout, 60_000);
    assert.equal(config.endpoints[1]!.health.intervalMs, 15_000);
    assert.equal(config.endpoints[1]!.health.path, "/models");

    const summary = endpointSummary(config.endpoints[0]!);
    const text = JSON.stringify(summary);

    assert.equal(summary.keySource, "env:BERTH_KEY+command");
    assert.deepEqual(summary.headers, ["X-Team"]);
    assert.ok(!text.includes("berth key"));
    assert.ok(!text.includes("lab-secret"));
});

test("strict config refuses bad fields with a path and never quotes a secret", () => {
    const valid = {
        name: "local",
        baseUrl: "http://127.0.0.1:8080/v1",
        key: "none",
        concurrency: 1,
        locality: "loopback",
    };
    const cases: { value: unknown; match: RegExp }[] = [
        { value: [], match: /endpoints\.json must be an object/ },
        { value: { schemaVersion: 2, endpoints: [] }, match: /schemaVersion must be 1/ },
        {
            value: { schemaVersion: 1, endpoints: [], extra: true },
            match: /extra is not a known field/,
        },
        { value: { schemaVersion: 1, endpoints: "no" }, match: /endpoints must be a list/ },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, name: "BAD NAME" }] },
            match: /name must be/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, kind: "modelhelm" }] },
            match: /kind must be/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, baseUrl: "ftp://x/v1" }] },
            match: /baseUrl must start/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, baseUrl: "http://u:p@x/v1" }] },
            match: /user name or password/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, baseUrl: "http://x/v1?q=1" }] },
            match: /query or fragment/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, key: undefined }] },
            match: /key is required/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, key: {} }] },
            match: /must name env, command/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, key: { env: "BAD-NAME" } }] },
            match: /env must be/,
        },
        {
            value: {
                schemaVersion: 1,
                endpoints: [{ ...valid, key: { command: "echo topsecret\nx" } }],
            },
            match: /line break/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, headers: { authorization: "x" } }] },
            match: /not an allowed header/,
        },
        {
            value: {
                schemaVersion: 1,
                endpoints: [{ ...valid, headers: { "X-A": "line\nsecret" } }],
            },
            match: /without line breaks/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, concurrency: 0 }] },
            match: /concurrency must be/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, concurrency: 1.5 }] },
            match: /concurrency must be/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, locality: "mars" }] },
            match: /locality must be/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, timeout: 50 }] },
            match: /timeout must be/,
        },
        { value: { schemaVersion: 1, endpoints: [{ ...valid, models: [""] }] }, match: /model id/ },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, health: { path: "/../x" } }] },
            match: /health\.path/,
        },
        {
            value: { schemaVersion: 1, endpoints: [{ ...valid, health: { failures: 0 } }] },
            match: /health\.failures/,
        },
        {
            value: {
                schemaVersion: 1,
                endpoints: [valid, { ...valid, baseUrl: "http://127.0.0.1:8081/v1" }],
            },
            match: /duplicate endpoint name/,
        },
    ];

    for (const { value, match } of cases) {
        assert.throws(
            () => parseEndpointsConfig(value),
            (error: unknown) => {
                assert.ok(error instanceof EndpointsConfigError);
                assert.match(error.message, match);
                assert.ok(!error.message.includes("topsecret"));
                assert.ok(!error.message.includes("line\nsecret"));

                return true;
            },
        );
    }
});

test("missing config is empty; empty and malformed files are strict errors", () => {
    const dir = join(root, "endpoints-config");

    assert.deepEqual(loadEndpointsConfigFile(join(dir, "absent.json")), {
        schemaVersion: 1,
        endpoints: [],
    });

    mkdirSync(dir, { recursive: true });
    const empty = join(dir, "empty.json");
    const bad = join(dir, "bad.json");

    writeFileSync(empty, "  \n");
    writeFileSync(bad, "{not json");
    assert.throws(() => loadEndpointsConfigFile(empty), /empty/);
    assert.throws(() => loadEndpointsConfigFile(bad), /not valid JSON/);
});

// ─── Key resolution, cache, and masking ─────────────────────────────────────

test("KeyResolver reads env, falls back to a command, caches bounded, and never echoes output", async () => {
    let calls = 0;
    let now = 1000;
    let output: Awaited<ReturnType<typeof runShellCommand>> = {
        stdout: " tok-from-command\n",
        code: 0,
        timedOut: false,
        overflow: false,
    };
    const resolver = new KeyResolver({
        env: { PRESENT: " env-token \n" },
        now: () => now,
        ttlMs: 100,
        maxEntries: 2,
        runCommand: async () => {
            calls++;

            return output;
        },
    });

    assert.equal(await resolver.resolve({ kind: "none" }), undefined);
    assert.equal(await resolver.resolve({ kind: "env", env: "PRESENT" }), "env-token");
    assert.equal(
        await resolver.resolve({ kind: "env-or-command", env: "PRESENT", command: "ignored" }),
        "env-token",
    );
    assert.equal(calls, 0);
    assert.equal(await resolver.resolve({ kind: "command", command: "cmd-a" }), "tok-from-command");
    assert.equal(await resolver.resolve({ kind: "command", command: "cmd-a" }), "tok-from-command");
    assert.equal(calls, 1);
    assert.equal(resolver.size, 1);
    now += 101;
    await resolver.resolve({ kind: "command", command: "cmd-a" });
    assert.equal(calls, 2);
    await resolver.resolve({ kind: "env-or-command", env: "MISSING", command: "cmd-b" });
    await resolver.resolve({ kind: "command", command: "cmd-c" });
    assert.equal(resolver.size, 2);

    await assert.rejects(
        resolver.resolve({ kind: "env", env: "MISSING" }),
        (error: unknown) =>
            error instanceof KeyResolutionError &&
            error.code === "env_missing" &&
            error.message.includes("MISSING"),
    );

    const cases: {
        result: Awaited<ReturnType<typeof runShellCommand>>;
        code: string;
        match: RegExp;
    }[] = [
        {
            result: { stdout: "SECRET-OUT", code: null, timedOut: true, overflow: false },
            code: "command_timeout",
            match: /timed out/,
        },
        {
            result: { stdout: "", code: null, timedOut: false, overflow: true },
            code: "command_too_large",
            match: /too much output/,
        },
        {
            result: { stdout: "SECRET-OUT", code: 3, timedOut: false, overflow: false },
            code: "command_failed",
            match: /exit code 3/,
        },
        {
            result: { stdout: "", code: 0, timedOut: false, overflow: false },
            code: "command_empty",
            match: /no key/,
        },
        {
            result: { stdout: "one\ntwo", code: 0, timedOut: false, overflow: false },
            code: "command_invalid",
            match: /more than one line/,
        },
        {
            result: {
                stdout: "",
                code: null,
                timedOut: false,
                overflow: false,
                spawnError: "failed",
            },
            code: "command_failed",
            match: /could not start/,
        },
    ];

    for (const each of cases) {
        output = each.result;
        await assert.rejects(
            resolver.resolve({ kind: "command", command: `fail-${each.code}` }),
            (error: unknown) => {
                assert.ok(error instanceof KeyResolutionError);
                assert.equal(error.code, each.code);
                assert.match(error.message, each.match);
                assert.ok(!error.message.includes("SECRET-OUT"));

                return true;
            },
        );
    }

    // The default runner: a real shell command works, and a failing command's stdout stays out of the error.
    const real = new KeyResolver({ ttlMs: 0 });

    assert.equal(
        await real.resolve({ kind: "command", command: "printf real-token-123" }),
        "real-token-123",
    );
    await assert.rejects(
        real.resolve({ kind: "command", command: "printf SECRET-MARK; exit 4" }),
        (error: unknown) =>
            error instanceof KeyResolutionError &&
            error.message.includes("exit code 4") &&
            !error.message.includes("SECRET-MARK"),
    );

    resolver.clear();
    assert.equal(resolver.size, 0);
});

test("parseOpenAIModelIds is bounded and ignores unusable entries", () => {
    assert.deepEqual(
        parseOpenAIModelIds({
            data: [{ id: "a" }, { id: " a " }, { id: "" }, { id: 3 }, null, { id: "b" }],
        }),
        ["a", "b"],
    );
    assert.throws(() => parseOpenAIModelIds({}), /no data array/);
});

// ─── Discovery, health transitions, and backoff ─────────────────────────────

test("health probes transition healthy/degraded/unavailable and recover; backoff doubles", async () => {
    let mode: "ok" | "fail" | "slow" = "ok";
    const server = await mockServer((request, response) => {
        if (request.url !== "/v1/models") {
            response.writeHead(404).end();

            return;
        }

        if (mode === "ok") {
            modelsReply(response, ["alpha", "beta", "alpha"]);
        } else if (mode === "fail") {
            response.writeHead(503).end("down");
        } else {
            setTimeout(() => modelsReply(response, ["late"]), 300);
        }
    });
    let now = 10_000;
    const registry = registryOf(
        [
            baseEndpoint({
                name: "ep",
                baseUrl: server.baseUrl,
                models: ["configured"],
                timeout: 150,
                health: {
                    intervalMs: 100,
                    timeoutMs: 60,
                    path: "/models",
                    failures: 2,
                    backoffMaxMs: 400,
                },
            }),
        ],
        { now: () => now },
    );

    try {
        await registry.refresh({ health: true, discover: true, berth: false, adapters: false });
        let status = registry.status().endpoints[0]!;

        assert.equal(status.state, "healthy");
        assert.equal(status.consecutiveFailures, 0);
        assert.deepEqual(status.discoveredModels, ["alpha", "beta"]);
        assert.deepEqual(status.models, ["configured", "alpha", "beta"]);
        assert.equal(status.nextCheckAt, now + 100);
        assert.ok(status.lastProbeLatencyMs !== undefined);
        assert.equal(server.requests.length, 1);

        mode = "fail";
        await registry.probeEndpoint("ep");
        status = registry.status().endpoints[0]!;
        assert.equal(status.state, "degraded");
        assert.equal(status.consecutiveFailures, 1);
        assert.equal(status.reason, "HTTP 503");
        assert.equal(status.nextCheckAt, now + 100);

        now += 100;
        await registry.probeEndpoint("ep");
        status = registry.status().endpoints[0]!;
        assert.equal(status.state, "unavailable");
        assert.equal(status.consecutiveFailures, 2);
        assert.equal(status.nextCheckAt, now + 200);

        mode = "ok";
        now += 200;
        await registry.probeEndpoint("ep");
        status = registry.status().endpoints[0]!;
        assert.equal(status.state, "healthy");
        assert.equal(status.consecutiveFailures, 0);
        assert.equal(status.reason, undefined);
        assert.equal(status.nextCheckAt, now + 100);

        mode = "slow";
        now += 100;
        await registry.probeEndpoint("ep");
        status = registry.status().endpoints[0]!;
        assert.equal(status.state, "degraded");
        assert.equal(status.reason, "timed out");
    } finally {
        registry.close();
        await server.close();
    }

    assert.equal(healthDelayMs(0, 1000, 10_000), 1000);
    assert.equal(healthDelayMs(1, 1000, 10_000), 1000);
    assert.equal(healthDelayMs(2, 1000, 10_000), 2000);
    assert.equal(healthDelayMs(3, 1000, 10_000), 4000);
    assert.equal(healthDelayMs(20, 1000, 10_000), 10_000);
});

test("model discovery has a bounded timeout and keeps configured models on failure", async () => {
    const server = await mockServer((_request, response) => {
        setTimeout(() => modelsReply(response, ["late"]), 400);
    });
    const registry = registryOf(
        [
            baseEndpoint({
                name: "slow",
                baseUrl: server.baseUrl,
                models: ["configured"],
                timeout: 120,
            }),
        ],
        { now: () => 1000 },
    );

    try {
        const started = Date.now();
        const result = await registry.refreshModels("slow");
        const elapsed = Date.now() - started;

        assert.match(result.error ?? "", /timed out/);
        assert.deepEqual(result.models, ["configured"]);
        assert.deepEqual(result.discovered, []);
        assert.equal(
            registry.status().endpoints[0]!.discoveryError,
            "Discovery timed out after 120 ms.",
        );
        assert.ok(elapsed < 350, `discovery waited ${String(elapsed)} ms`);
    } finally {
        registry.close();
        await server.close();
    }
});

// ─── Queue fairness, concurrency, wait estimate, and abort ──────────────────

test("EndpointQueue keeps per-model fair queues, concurrency, wait estimates, and abort cleanup", async () => {
    let now = 1000;
    const queue = new EndpointQueue({ endpoint: "ep", concurrency: 1, now: () => now });
    const order: string[] = [];
    const positions: Record<string, number[]> = {};

    const lease1 = await queue.acquire("m", { personId: "p1" });

    const listPush = (
        name: string,
        info: {
            position: number;
            waitEstimateMs: number;
            endpoint: string;
            model: string;
            waiting: number;
            inFlight: number;
        },
    ) => {
        positions[name] ??= [];
        positions[name]!.push(info.position);
        assert.equal(info.endpoint, "ep");
        assert.equal(info.model, "m");
        assert.ok(info.waitEstimateMs > 0);
    };

    const q2 = queue.acquire("m", {
        personId: "p1",
        onWait: (info) => {
            listPush("q2", info);
        },
    });
    const q3 = queue.acquire("m", {
        personId: "p2",
        onWait: (info) => {
            listPush("q3", info);
        },
    });
    const q4 = queue.acquire("m", {
        personId: "p1",
        onWait: (info) => {
            listPush("q4", info);
        },
    });

    q2.then((lease) => {
        order.push("q2");
        void lease;
    });
    q3.then(() => order.push("q3"));
    q4.then(() => order.push("q4"));
    now += 50;

    const view = queue.view();

    assert.equal(view.inFlight, 1);
    assert.equal(view.queued, 3);
    assert.equal(view.models[0]!.model, "m");
    assert.equal(view.models[0]!.waiting, 3);
    assert.equal(queue.waitingFor("m"), 3);

    lease1.release();
    const lease2 = await q2;

    now += 50;
    assert.equal(queue.inFlight, 1);
    lease2.release();
    const lease3 = await q3;

    lease3.release();
    const lease4 = await q4;

    lease4.release();
    assert.deepEqual(order, ["q2", "q3", "q4"]);

    // q3 waited behind p1's first request but passed p1's second once p1 yielded.
    assert.ok((positions.q3 ?? []).some((position) => position === 1));

    // A single model queue serves the oldest model head first across models.
    const multi = new EndpointQueue({ endpoint: "multi", concurrency: 1, now: () => now });
    const held = await multi.acquire("m1", { personId: "p" });
    const waitM2 = multi.acquire("m2", { personId: "p" });
    const waitM1 = multi.acquire("m1", { personId: "other" });
    let m2First = false;

    waitM2.then(() => {
        m2First = true;
    });
    waitM1.then(() => {
        assert.equal(m2First, true);
    });
    held.release();
    const leaseM2 = await waitM2;

    leaseM2.release();
    const leaseM1 = await waitM1;

    leaseM1.release();

    // Concurrency above one grants both immediately; recordDuration feeds the wait estimate.
    const wide = new EndpointQueue({ endpoint: "wide", concurrency: 2, now: () => now });

    wide.recordDuration(500);
    assert.equal(wide.waitEstimateForNew("m"), 0);
    const w1 = await wide.acquire("m", { personId: "a" });
    const w2 = await wide.acquire("m", { personId: "b" });

    assert.equal(wide.inFlight, 2);
    const w3 = wide.acquire("m", { personId: "c" });
    const abort = new AbortController();
    const aborted = wide.acquire("m", { personId: "d", signal: abort.signal });

    abort.abort();
    await assert.rejects(
        aborted,
        (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    assert.equal(wide.queued, 1);
    w1.release();
    const w3lease = await w3;

    assert.ok(w3lease.queuedMs >= 0);
    w2.release();
    w3lease.release();

    // Already-aborted signals reject without queueing.
    await assert.rejects(
        wide.acquire("m", { signal: abort.signal }),
        (error: unknown) => error instanceof Error && error.name === "AbortError",
    );
    wide.drain("gone");
    assert.equal(wide.queued, 0);
});

// ─── Registry selection, queue migration, cache preference ──────────────────

test("failed endpoint leaves rotation and its queued request moves to the next endpoint", async () => {
    let aMode: "ok" | "fail" = "ok";
    const serverA = await mockServer((request, response) => {
        if (aMode === "ok" && request.url === "/v1/models") {
            modelsReply(response, ["m"]);
        } else {
            response.writeHead(503).end();
        }
    });
    const serverB = await mockServer((request, response) => {
        if (request.url === "/v1/models") {
            modelsReply(response, ["m"]);
        } else {
            response.writeHead(404).end();
        }
    });
    const registry = registryOf(
        [
            baseEndpoint({
                name: "a",
                baseUrl: serverA.baseUrl,
                models: ["m"],
                health: {
                    intervalMs: 100,
                    timeoutMs: 500,
                    path: "/models",
                    failures: 2,
                    backoffMaxMs: 1000,
                },
            }),
            baseEndpoint({
                name: "b",
                baseUrl: serverB.baseUrl,
                models: ["m"],
                health: {
                    intervalMs: 100,
                    timeoutMs: 500,
                    path: "/models",
                    failures: 2,
                    backoffMaxMs: 1000,
                },
            }),
        ],
        { now: () => 5000 },
    );

    try {
        await registry.probeEndpoint("a");
        await registry.probeEndpoint("b");
        assert.equal(
            registry.status().endpoints.every((endpoint) => endpoint.state === "healthy"),
            true,
        );

        const heldA = await registry.acquire({ model: "m", sessionId: "s-a", personId: "p1" });

        assert.equal(heldA.endpoint, "a");
        const heldB = await registry.acquire({ model: "m", sessionId: "s-b", personId: "p2" });

        assert.equal(heldB.endpoint, "b");

        const seen: QueueWaitInfoLike[] = [];
        const waiting = registry.acquire({
            model: "m",
            sessionId: "s-a",
            personId: "p1",
            onWait: (info) => seen.push(info),
        });

        assert.equal(seen.at(-1)?.endpoint, "a");

        aMode = "fail";
        await registry.probeEndpoint("a");
        assert.equal(
            registry.status().endpoints.find((endpoint) => endpoint.name === "a")!.state,
            "degraded",
        );
        await registry.probeEndpoint("a");
        const status = registry.status();

        assert.equal(
            status.endpoints.find((endpoint) => endpoint.name === "a")!.state,
            "unavailable",
        );
        assert.equal(
            status.endpoints.find((endpoint) => endpoint.name === "a")!.reason,
            "HTTP 503",
        );
        assert.equal(status.endpoints.find((endpoint) => endpoint.name === "b")!.queued, 1);
        assert.equal(seen.at(-1)?.endpoint, "b");

        heldB.release();
        const moved = await waiting;

        assert.equal(moved.endpoint, "b");
        assert.equal(moved.moved, true);
        assert.equal(moved.movedFrom, "a");
        moved.release();
        heldA.release();
    } finally {
        registry.close();
        await serverA.close();
        await serverB.close();
    }
});

type QueueWaitInfoLike = { endpoint: string; model: string; position: number };

test("a queued request fails with an actionable reason when no endpoint can serve it", async () => {
    let mode: "ok" | "fail" = "ok";
    const server = await mockServer((request, response) => {
        if (mode === "ok" && request.url === "/v1/models") {
            modelsReply(response, ["m"]);
        } else {
            response.writeHead(500).end();
        }
    });
    const registry = registryOf(
        [
            baseEndpoint({
                name: "only",
                baseUrl: server.baseUrl,
                models: ["m"],
                health: {
                    intervalMs: 100,
                    timeoutMs: 500,
                    path: "/models",
                    failures: 1,
                    backoffMaxMs: 1000,
                },
            }),
        ],
        { now: () => 7000 },
    );

    try {
        await registry.probeEndpoint("only");
        const held = await registry.acquire({ model: "m", sessionId: "s" });
        const queued = registry.acquire({ model: "m", sessionId: "s" });

        mode = "fail";
        await registry.probeEndpoint("only");
        await assert.rejects(queued, (error: unknown) => {
            assert.ok(error instanceof EndpointSelectionError);
            assert.equal(error.code, "all_unavailable");
            assert.match(error.message, /only \(HTTP 500\)/);
            assert.match(error.message, /refresh/);

            return true;
        });
        held.release();

        const missing = registry.select({ model: "absent" });

        assert.equal(missing.ok, false);

        if (!missing.ok) {
            assert.equal(missing.code, "no_endpoint_for_model");
            assert.match(missing.reason, /No endpoint serves model "absent"/);
        }

        await assert.rejects(
            registry.acquire({ model: "absent" }),
            (error: unknown) =>
                error instanceof EndpointSelectionError && error.code === "no_endpoint_for_model",
        );
    } finally {
        registry.close();
        await server.close();
    }
});

test("selection prefers room, then a session's cache-warm endpoint, and shows a move", async () => {
    const serverA = await mockServer((_request, response) => modelsReply(response, ["m"]));
    const serverB = await mockServer((_request, response) => modelsReply(response, ["m"]));
    const registry = registryOf(
        [
            baseEndpoint({
                name: "a-cloud",
                baseUrl: serverA.baseUrl,
                models: ["m"],
                locality: "cloud",
            }),
            baseEndpoint({
                name: "b-local",
                baseUrl: serverB.baseUrl,
                models: ["m"],
                locality: "loopback",
            }),
        ],
        { now: () => 9000 },
    );

    try {
        await registry.probeEndpoint("a-cloud");
        await registry.probeEndpoint("b-local");

        // With no cache history, loopback wins the tie.
        const cold = registry.select({ model: "m", sessionId: "s1" });

        assert.equal(cold.ok && cold.selection.endpoint, "b-local");

        // Occupy b-local so s1's first request warms a-cloud instead.
        const holdB = await registry.acquire({ model: "m", sessionId: "other", personId: "other" });

        assert.equal(holdB.endpoint, "b-local");
        const warmA = await registry.acquire({ model: "m", sessionId: "s1", personId: "p1" });

        assert.equal(warmA.endpoint, "a-cloud");
        warmA.release();
        holdB.release();

        // Now both have room: cache affinity beats locality.
        const warm = registry.select({ model: "m", sessionId: "s1" });

        assert.equal(warm.ok && warm.selection.endpoint, "a-cloud");
        assert.equal(warm.ok && warm.selection.cached, true);
        assert.equal(warm.ok && warm.selection.moved, false);

        // Occupy a-cloud with the warm session: s1 moves to the free endpoint and the move is visible.
        const holdA = await registry.acquire({ model: "m", sessionId: "s1", personId: "p1" });

        assert.equal(holdA.endpoint, "a-cloud");
        const movedSelect = registry.select({ model: "m", sessionId: "s1" });

        assert.equal(movedSelect.ok && movedSelect.selection.endpoint, "b-local");
        assert.equal(movedSelect.ok && movedSelect.selection.cached, false);
        assert.equal(movedSelect.ok && movedSelect.selection.moved, true);
        assert.equal(movedSelect.ok && movedSelect.selection.movedFrom, "a-cloud");

        const moved = await registry.acquire({ model: "m", sessionId: "s1", personId: "p1" });

        assert.equal(moved.endpoint, "b-local");
        assert.equal(moved.moved, true);
        assert.equal(moved.movedFrom, "a-cloud");
        moved.release();
        holdA.release();

        registry.noteRequest("a-cloud", "m", { durationMs: 800, sessionId: "s2" });
        const statusA = registry
            .status()
            .endpoints.find((endpoint) => endpoint.name === "a-cloud")!;

        assert.equal(statusA.avgLatencyMs, 800);
        assert.equal(registry.runtimeForProvider(providerIdFor("a-cloud"))?.name, "a-cloud");
    } finally {
        registry.close();
        await serverA.close();
        await serverB.close();
    }
});

// ─── Berth and ModelHelm adapters ───────────────────────────────────────────

test("Berth adapter parses status safely, detects the loopback gateway, and masks failures", async () => {
    const fixture = {
        api: 3,
        version: "0.6.1",
        gpus: [{ card: "gpu0", index: 0, name: "RTX 4090", used: 100, total: 1000, free: 900 }],
        leases: [
            {
                card: "gpu0",
                id: "L1",
                engine: "llama-swap",
                group: "qwen",
                priority: "foreground",
                state: "active",
                used: 100,
                needs: 200,
                age_seconds: 5,
            },
        ],
        waiting: [
            {
                id: "L2",
                engine: "strata",
                state: "waiting",
                position: 1,
                estimate_start_s: 12.5,
                age_seconds: 2,
            },
        ],
        engines: [
            {
                name: "llama-swap",
                type: "llama-swap",
                url: "http://127.0.0.1:8080",
                up: true,
                state: "up",
                models: [{ name: "qwen", state: "ready" }],
                metrics: { processing: 1, waiting: 2 },
            },
        ],
    };
    const parsed = parseBerthStatus(fixture, 1234);

    assert.equal(parsed.version, "0.6.1");
    assert.equal(parsed.api, 3);
    assert.equal(parsed.cards[0]!.freeBytes, 900);
    assert.equal(parsed.leases[0]!.engine, "llama-swap");
    assert.equal(parsed.leases[0]!.position, undefined);
    assert.equal(parsed.waiting[0]!.position, 1);
    assert.equal(parsed.waiting[0]!.estimateStartSeconds, 12.5);
    assert.equal(parsed.engines[0]!.models?.[0], "qwen");
    assert.equal(parsed.engines[0]!.queue, 3);
    assert.equal(isBerthGatewayUrl("http://127.0.0.1:9799/v1"), true);
    assert.equal(isBerthGatewayUrl("http://localhost:9799/v1"), true);
    assert.equal(isBerthGatewayUrl("http://127.0.0.1:8080/v1"), false);
    assert.equal(isBerthGatewayUrl("http://10.0.0.2:9799/v1"), false);

    const preset = berthEndpointPreset();

    assert.equal(preset.baseUrl, "http://127.0.0.1:9799/v1");
    assert.equal(preset.key.kind, "command");
    assert.equal(preset.locality, "loopback");
    assert.equal(
        parseEndpointsConfig({
            schemaVersion: 1,
            endpoints: [
                {
                    name: preset.name,
                    kind: preset.kind,
                    baseUrl: preset.baseUrl,
                    key: { command: "berth key" },
                    concurrency: preset.concurrency,
                    locality: preset.locality,
                },
            ],
        }).endpoints[0]!.name,
        "berth",
    );

    const ok = new BerthAdapter({
        now: () => 42,
        runStatus: async () => ({
            stdout: JSON.stringify(fixture),
            code: 0,
            timedOut: false,
            overflow: false,
        }),
    });

    const status = await ok.status();

    assert.equal(status.available, true);

    if (status.available) {
        assert.equal(status.checkedAt, 42);
        assert.equal(status.leases.length, 1);
    }

    const failures: { output: CommandOutput; error: RegExp }[] = [
        {
            output: { stdout: "SECRET-STATUS", code: 2, timedOut: false, overflow: false },
            error: /exit code 2/,
        },
        {
            output: { stdout: "SECRET-STATUS", code: null, timedOut: true, overflow: false },
            error: /timed out/,
        },
        {
            output: { stdout: "SECRET-STATUS", code: null, timedOut: false, overflow: true },
            error: /too large/,
        },
        {
            output: { stdout: "not json SECRET-STATUS", code: 0, timedOut: false, overflow: false },
            error: /not JSON/,
        },
        {
            output: {
                stdout: "",
                code: null,
                timedOut: false,
                overflow: false,
                spawnError: "failed",
            },
            error: /failed/,
        },
    ];

    for (const each of failures) {
        const adapter = new BerthAdapter({ now: () => 7, runStatus: async () => each.output });
        const failed = await adapter.status();

        assert.equal(failed.available, false);

        if (!failed.available) {
            assert.match(failed.error, each.error);
            assert.ok(!failed.error.includes("SECRET-STATUS"));
        }
    }

    // The Berth key command runs at request time; its output is sent as a Bearer token and never reported.
    const keyCalls: string[] = [];
    let authorization: string | null | undefined;
    const keyed = new EndpointRegistry({
        keys: new KeyResolver({
            ttlMs: 0,
            runCommand: async (command) => {
                keyCalls.push(command);

                return { stdout: "berth-secret-key\n", code: 0, timedOut: false, overflow: false };
            },
        }),
        fetch: async (_input, init) => {
            authorization = new Headers(init?.headers).get("authorization");

            return new Response(JSON.stringify({ data: [{ id: "qwen" }] }), {
                status: 200,
                headers: { "content-type": "application/json" },
            });
        },
    });

    keyed.configure({ schemaVersion: 1, endpoints: [berthEndpointPreset()] });
    await keyed.probeEndpoint("berth");
    assert.deepEqual(keyCalls, ["berth key"]);
    assert.equal(authorization, "Bearer berth-secret-key");
    assert.equal(keyed.status().endpoints[0]!.state, "healthy");
    assert.ok(!JSON.stringify(keyed.status()).includes("berth-secret-key"));
    keyed.close();

    // Registry attaches Berth status to a kind=berth endpoint without spawning or loading anything.
    const registry = registryOf(
        [
            baseEndpoint({
                name: "berth",
                kind: "berth",
                baseUrl: "http://127.0.0.1:9799/v1",
                models: ["qwen"],
            }),
        ],
        { berth: ok, now: () => 100 },
    );

    try {
        await registry.refresh({ health: false, discover: false, berth: true, adapters: false });
        const endpoint = registry.status().endpoints[0]!;

        assert.equal(endpoint.kind, "berth");
        assert.equal(endpoint.locality, "loopback");
        assert.equal(endpoint.baseUrl, "http://127.0.0.1:9799/v1");
        assert.equal(endpoint.berth?.available, true);
    } finally {
        registry.close();
    }
});

test("ModelHelm boundary reports the verified MCP stdio contract and accepts an injected adapter", async () => {
    const contract = MODELHELM_CONTRACT;

    assert.equal(contract.transport, "mcp-stdio");
    assert.equal(contract.httpGateway, false);
    assert.ok(contract.tools.includes("delegate_task"));
    assert.ok(contract.tools.includes("classify_task"));
    assert.ok(contract.repository.includes("ModelHelm"));

    const fallback = await new UnconfiguredModelHelmAdapter(() => 55).status();

    assert.equal(fallback.available, false);
    assert.equal(fallback.checkedAt, 55);
    assert.match(fallback.reason ?? "", /MCP stdio/);
    assert.equal(fallback.contract.httpGateway, false);

    const registry = new EndpointRegistry({ now: () => 77 });

    assert.equal(registry.status().adapters.modelhelm.contract.transport, "mcp-stdio");
    await registry.refreshModelHelm();
    assert.equal(registry.status().adapters.modelhelm.available, false);

    const injected = new EndpointRegistry({
        now: () => 88,
        modelhelm: {
            status: async () => ({
                available: true,
                transport: "mcp-stdio",
                checkedAt: 88,
                contract,
                reason: "test adapter",
                tools: ["get_status"],
            }),
        },
    });

    await injected.refreshModelHelm();
    assert.equal(injected.status().adapters.modelhelm.available, true);
    assert.equal(injected.status().adapters.modelhelm.reason, "test adapter");
    registry.close();
    injected.close();
});

test("piApiKeySpec uses only key references, never resolved values", () => {
    assert.equal(piApiKeySpec({ kind: "none" }), "none");
    assert.equal(piApiKeySpec({ kind: "env", env: "MY_KEY" }), "$MY_KEY");
    assert.equal(piApiKeySpec({ kind: "command", command: "berth key" }), "!berth key");
    assert.equal(
        piApiKeySpec(
            { kind: "env-or-command", env: "MY_KEY", command: "berth key" },
            { MY_KEY: "secret" },
        ),
        "$MY_KEY",
    );
    assert.equal(
        piApiKeySpec({ kind: "env-or-command", env: "MY_KEY", command: "berth key" }, {}),
        "!berth key",
    );
});

// ─── Lane integration ───────────────────────────────────────────────────────

test("installEndpointLane queues endpoint provider streams on the registry and errors cleanly without an endpoint", async () => {
    const server = await mockServer((_request, response) => modelsReply(response, ["m"]));
    const registry = registryOf(
        [baseEndpoint({ name: "lane", baseUrl: server.baseUrl, models: ["m"], concurrency: 1 })],
        { now: () => 1000 },
    );
    let active = 0;
    let maxActive = 0;
    const model = {
        id: "m",
        provider: providerIdFor("lane"),
        api: "openai-completions",
        baseUrl: server.baseUrl,
        name: "m",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1000,
        maxTokens: 100,
    } as unknown as Model<Api>;
    const models: { streamSimple: StreamSimpleModel } = {
        streamSimple: () => {
            const stream = createAssistantMessageEventStream();

            active++;
            maxActive = Math.max(maxActive, active);
            setTimeout(() => {
                active--;
                const message = {
                    role: "assistant",
                    content: [{ type: "text", text: "ok" }],
                    api: model.api,
                    provider: model.provider,
                    model: model.id,
                    usage: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: "stop",
                    timestamp: Date.now(),
                } as AssistantMessage;

                stream.push({ type: "done", reason: "stop", message });
                stream.end(message);
            }, 20);

            return stream;
        },
    };

    try {
        installEndpointLane(models, registry);
        const context = { messages: [] };
        const first = models.streamSimple(model, context as never);
        const second = models.streamSimple(model, context as never);
        const [one, two] = await Promise.all([first.result(), second.result()]);

        assert.equal(one.stopReason, "stop");
        assert.equal(two.stopReason, "stop");
        assert.equal(maxActive, 1);

        const recordings = registry.status().endpoints[0]!;

        assert.ok(recordings.avgLatencyMs !== undefined);
        assert.equal(recordings.inFlight, 0);

        const missing = models.streamSimple(
            { ...model, id: "other" } as Model<Api>,
            context as never,
        );
        const result = await missing.result();

        assert.equal(result.stopReason, "error");
        assert.match(result.errorMessage ?? "", /No endpoint serves model "other"/);
    } finally {
        registry.close();
        await server.close();
    }
});

// ─── App integration, provider registration, routes, and CLI ────────────────

test("app registers endpoint providers, exposes owner-only routes, and keeps secrets out of responses", async () => {
    const server = await mockServer((request, response) => {
        if (request.url === "/v1/models") {
            modelsReply(response, ["alpha", "beta"]);
        } else {
            response.writeHead(404).end();
        }
    });
    const dataDir = join(root, "endpoints-app");
    const configPath = join(dataDir, "endpoints.json");
    const secret = "endpoint-secret-value-123456";
    const previous = process.env.ENDPOINT_TEST_KEY;

    process.env.ENDPOINT_TEST_KEY = secret;
    mkdirSync(dataDir, { recursive: true });
    // Write the config in wire shape, as an owner edits it.
    writeFileSync(
        configPath,
        JSON.stringify({
            schemaVersion: 1,
            endpoints: [
                {
                    name: "local-test",
                    baseUrl: server.baseUrl,
                    key: { env: "ENDPOINT_TEST_KEY" },
                    models: ["alpha"],
                    headers: { "X-Owner": "header-secret-value" },
                    concurrency: 1,
                    locality: "loopback",
                    timeout: 2000,
                    health: {
                        intervalMs: 60_000,
                        timeoutMs: 500,
                        path: "/models",
                        failures: 2,
                        backoffMaxMs: 1000,
                    },
                },
            ],
        }),
    );

    const app: App = await openApp(scriptedModel(echo), dataDir);
    const httpServer: Server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${String((httpServer.address() as { port: number }).port)}`;
    const guestToken = app.config.addUser("Gale", "guest").token;

    const call = async (
        who: "owner" | "guest" | "none",
        path: string,
        options: { method?: string; body?: unknown; header?: boolean } = {},
    ) => {
        const headers: Record<string, string> = {
            ...(who === "owner"
                ? { authorization: `Bearer ${app.config.ownerToken}` }
                : who === "guest"
                  ? { authorization: `Bearer ${guestToken}` }
                  : {}),
            ...(options.header === false ? {} : { "x-pocket": "1" }),
            ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        };
        const response = await fetch(`${base}/api/x/endpoints/${path}`, {
            method: options.method ?? "GET",
            headers,
            ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        });
        const text = await response.text();
        let data: unknown = text;

        try {
            data = JSON.parse(text);
        } catch {
            // Keep text.
        }

        return { status: response.status, text, data: data as Record<string, unknown> };
    };

    try {
        const loaded = app.loader.list().find((each) => each.file === "endpoints.ts");

        assert.ok(loaded);
        assert.equal(loaded.enabled, true);
        assert.equal(loaded.title, "Endpoint registry");
        assert.match(loaded.summary, /Endpoint registry/);
        assert.ok(app.loader.extensionNames().includes("pocket-endpoints"));
        assert.ok(app.webs.match("endpoints", "GET", ["list"], owner(app)) !== undefined);

        const providerId = providerIdFor("local-test");
        const provider = app.models.getProvider(providerId);

        assert.ok(provider, "endpoint provider is registered");
        assert.equal(provider?.baseUrl, server.baseUrl);
        const providerConfig = app.models.getRegisteredProviderConfig(providerId);
        const providerJson = JSON.stringify(providerConfig);

        assert.equal(providerConfig?.apiKey, "$ENDPOINT_TEST_KEY");
        assert.ok(!providerJson.includes(secret));
        assert.ok(
            !providerJson.includes("header-secret-value") || providerJson.includes("X-Owner"),
        );

        const refreshed = await app.endpoints.refresh({
            name: "local-test",
            health: true,
            discover: true,
            berth: false,
            adapters: true,
        });
        const endpoint = refreshed.endpoints[0]!;

        assert.equal(endpoint.state, "healthy");
        assert.deepEqual(endpoint.models, ["alpha", "beta"]);
        assert.equal(endpoint.providerRegistered, true);
        assert.equal(endpoint.keySource, "env:ENDPOINT_TEST_KEY");
        assert.ok(app.models.getModel(providerId, "beta") !== undefined);

        const list = await call("owner", "list");
        const status = await call("owner", "status");
        const health = await call("owner", "health");
        const select = await call("owner", "select?model=beta&session=s1");
        const missing = await call("owner", "select");

        assert.equal(list.status, 200);
        assert.equal(status.status, 200);
        assert.equal(health.status, 200);
        assert.equal(select.status, 200);
        assert.equal(missing.status, 400);

        for (const response of [list, status, health, select]) {
            assert.ok(!response.text.includes(secret));
            assert.ok(!response.text.includes("header-secret-value"));
        }

        assert.equal((select.data as { ok?: unknown }).ok, true);
        assert.equal((health.data as { ok?: unknown }).ok, true);

        assert.equal((await call("guest", "list")).status, 404);
        assert.equal((await call("none", "list")).status, 401);
        assert.equal((await call("owner", "list", { header: false })).status, 403);

        const refreshedRoute = await call("owner", "refresh", { method: "POST", body: {} });

        assert.equal(refreshedRoute.status, 200);
        assert.ok(!refreshedRoute.text.includes(secret));
        const reload = await call("owner", "refresh", { method: "POST", body: { reload: true } });

        assert.equal(reload.status, 200);
    } finally {
        httpServer.closeAllConnections();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        await app.close();

        if (previous === undefined) {
            delete process.env.ENDPOINT_TEST_KEY;
        } else {
            process.env.ENDPOINT_TEST_KEY = previous;
        }

        await server.close();
    }
});

test("hadal endpoints list/check prints stable JSON, refuses bad config, and probes localhost", async () => {
    const dir = join(root, "endpoints-cli");
    const file = join(dir, "endpoints.json");
    const server = await mockServer((request, response) => {
        if (request.url === "/v1/models") {
            modelsReply(response, ["probed-model"]);
        } else {
            response.writeHead(404).end();
        }
    });

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        file,
        JSON.stringify({
            schemaVersion: 1,
            endpoints: [
                {
                    name: "local",
                    baseUrl: server.baseUrl,
                    key: { command: "printf cli-secret-token" },
                    headers: { "X-Owner": "header-secret-value" },
                    models: ["configured"],
                    concurrency: 1,
                    locality: "loopback",
                    timeout: 1000,
                    health: {
                        intervalMs: 1000,
                        timeoutMs: 500,
                        path: "/models",
                        failures: 2,
                        backoffMaxMs: 2000,
                    },
                },
            ],
        }),
    );

    try {
        const list = await runCli(["list", "--json", "--file", file]);

        assert.equal(list.status, 0, list.stderr);
        const parsedList = JSON.parse(list.stdout) as {
            ok: boolean;
            endpoints: { name: string; keySource: string; headers: string[] }[];
        };

        assert.equal(parsedList.ok, true);
        assert.equal(parsedList.endpoints[0]!.name, "local");
        assert.equal(parsedList.endpoints[0]!.keySource, "command");
        assert.deepEqual(parsedList.endpoints[0]!.headers, ["X-Owner"]);
        assert.ok(!list.stdout.includes("printf"));
        assert.ok(!list.stdout.includes("cli-secret-token"));
        assert.ok(!list.stdout.includes("header-secret-value"));

        const check = await runCli(["check", "--json", "--file", file]);

        assert.equal(check.status, 0, check.stderr);
        const parsedCheck = JSON.parse(check.stdout) as {
            ok: boolean;
            checked: number;
            endpoints: { state: string }[];
        };

        assert.equal(parsedCheck.ok, true);
        assert.equal(parsedCheck.checked, 1);
        assert.equal(parsedCheck.endpoints[0]!.state, "configured");

        const probed = await runCli(["check", "--probe", "--json", "--file", file]);

        assert.equal(probed.status, 0, probed.stderr);
        const parsedProbe = JSON.parse(probed.stdout) as {
            ok: boolean;
            endpoints: {
                state: string;
                healthy: boolean;
                models: string[];
                discoveredModels: string[];
            }[];
        };

        assert.equal(parsedProbe.ok, true);
        assert.equal(parsedProbe.endpoints[0]!.state, "healthy");
        assert.equal(parsedProbe.endpoints[0]!.healthy, true);
        assert.ok(parsedProbe.endpoints[0]!.models.includes("probed-model"));
        assert.deepEqual(parsedProbe.endpoints[0]!.discoveredModels, ["probed-model"]);

        const human = await runCli(["list", "--file", file]);

        assert.equal(human.status, 0, human.stderr);
        assert.match(human.stdout, /local/);
        assert.ok(!human.stdout.includes("cli-secret-token"));

        const badFile = join(dir, "bad.json");

        writeFileSync(
            badFile,
            JSON.stringify({
                schemaVersion: 1,
                endpoints: [
                    {
                        name: "bad",
                        baseUrl: "http://127.0.0.1:8080/v1",
                        key: "none",
                        concurrency: 1,
                        locality: "loopback",
                        headers: { "X-Owner": "secret-value" },
                        unknownField: true,
                    },
                ],
            }),
        );
        const bad = await runCli(["list", "--json", "--file", badFile]);

        assert.equal(bad.status, 2);
        assert.match(bad.stderr, /unknownField/);
        assert.ok(!bad.stderr.includes("secret-value"));

        const help = await runCli(["--help"]);

        assert.equal(help.status, 0);
        assert.match(help.stdout, /hadal endpoints/);
    } finally {
        await server.close();
    }
});

after(() => {
    cleanUp();
});
