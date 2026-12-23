// Harness config in HADAL's runtime: harness.yaml supplies MCP servers when mcp-servers.json is absent, filters
// disabled/disabled_in entries, resolves env references in memory, reloads on edit, and merges under the legacy file
// with the legacy entry winning on the same name.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type App, cleanUp, openApp, root, scriptedModel, until } from "./helpers.ts";
import { formatHarnessYaml, validateHarnessConfig } from "../src/server/harness/schema.ts";

const fixture = join(import.meta.dirname, "fixtures", "mcp-server.mjs");
const dataDir = join(root, "harness-mcp");
const pidFile = join(root, "harness-mcp.pid");
const previousPid = process.env.HADAL_MCP_TEST_PID;
const model = scriptedModel();
let app: App | undefined;

function harnessFile(extra: Record<string, unknown> = {}): string {
    const raw = {
        schema_version: 1,
        metadata: { source: "test" },
        roles: {},
        skills: {},
        mcp_servers: {
            fake: {
                command: process.execPath,
                args: [fixture],
                env: { MCP_TEST_PID_FILE: { env: "HADAL_MCP_TEST_PID" } },
            },
            off: { command: process.execPath, args: [fixture], disabled: true },
            blocked: {
                command: process.execPath,
                args: [fixture],
                disabled_in: ["hadal"],
            },
            ...extra,
        },
    };
    const result = validateHarnessConfig(raw, "harness.yaml");

    assert.deepEqual(result.errors, []);

    return formatHarnessYaml(result.config!);
}

const tools = () =>
    app?.loader.list().find((each) => each.file === "mcp.ts")?.extensions[0]?.tools ?? [];

before(async () => {
    mkdirSync(dataDir, { recursive: true });
    process.env.HADAL_MCP_TEST_PID = pidFile;
    writeFileSync(join(dataDir, "harness.yaml"), harnessFile());
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();

    if (previousPid === undefined) {
        delete process.env.HADAL_MCP_TEST_PID;
    } else {
        process.env.HADAL_MCP_TEST_PID = previousPid;
    }

    cleanUp();
});

test("harness.yaml alone supplies MCP servers, resolves env refs, and drops disabled/disabled_in entries", async () => {
    assert.ok(app);
    assert.ok(tools().includes("mcp__fake__echo"));
    assert.ok(!tools().includes("mcp__off__echo"));
    assert.ok(!tools().includes("mcp__blocked__echo"));
    assert.ok(existsSync(pidFile), "env reference reached the stdio server");
    assert.match(readFileSync(pidFile, "utf8"), /^\d+$/);
});

test("editing harness.yaml hot reloads the servers, and mcp-servers.json merges over harness.yaml", async () => {
    assert.ok(app);

    // Add a second server in harness.yaml; the watcher reloads it.
    writeFileSync(
        join(dataDir, "harness.yaml"),
        harnessFile({
            added: { command: process.execPath, args: [fixture] },
        }),
    );
    await until(() => tools().includes("mcp__added__echo"), "the added harness.yaml MCP server");

    // The legacy file now has the same name (bad command wins => fake stops) and its own server.
    writeFileSync(
        join(dataDir, "mcp-servers.json"),
        JSON.stringify({
            mcpServers: {
                fake: { command: "/nonexistent-legacy-wins" },
                legacy: { command: process.execPath, args: [fixture] },
            },
        }),
    );
    await until(
        () => tools().includes("mcp__legacy__echo") && !tools().includes("mcp__fake__echo"),
        "legacy override and extra server to apply",
    );
    // The harness.yaml servers not shadowed by mcp-servers.json stay.
    assert.ok(tools().includes("mcp__added__echo"));

    // Removing the legacy file returns to the harness-only set (fake comes back).
    writeFileSync(join(dataDir, "mcp-servers.json"), JSON.stringify({ mcpServers: {} }));
    await until(
        () => tools().includes("mcp__fake__echo"),
        "fake to return after legacy override removal",
    );
});

test("an invalid harness.yaml is reported and leaves the legacy MCP config working", async () => {
    assert.ok(app);
    writeFileSync(join(dataDir, "harness.yaml"), "schema_version: 1\nroles: [\n");
    writeFileSync(
        join(dataDir, "mcp-servers.json"),
        JSON.stringify({
            mcpServers: { legacy: { command: process.execPath, args: [fixture] } },
        }),
    );
    await until(
        () => tools().includes("mcp__legacy__echo") && !tools().includes("mcp__added__echo"),
        "legacy server to stay after harness.yaml breaks",
    );
});
