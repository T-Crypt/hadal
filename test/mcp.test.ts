// MCP core: an `mcp-servers.json` stdio server reaches HADAL through tool search and codemode, keeps its tools
// through reconnects, refreshes schemas live, and stops its processes when the extension or app goes.
import {
    type App,
    cleanUp,
    context,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ToolRegistration } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";

const fixture = join(import.meta.dirname, "fixtures", "mcp-server.mjs");

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user") {
        const search = /^search (.+)$/.exec(text);

        if (search !== null) {
            return fauxAssistantMessage([fauxToolCall("tool_search", { query: search[1]! })], {
                stopReason: "toolUse",
            });
        }

        const match = /^run ([\s\S]+)$/.exec(text);

        if (match !== null) {
            return fauxAssistantMessage([fauxToolCall("codemode", { code: match[1]! })], {
                stopReason: "toolUse",
            });
        }
    }

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

const dataDir = join(root, "data-mcp");
const pidFile = join(root, "mcp.pid");
const model = scriptedModel(route);
let app: App;

const alive = (pid: number) => {
    try {
        process.kill(pid, 0);

        return true;
    } catch {
        return false;
    }
};

const mcpTools = () =>
    app.loader.list().find((each) => each.file === "mcp.ts")?.extensions[0]?.tools ?? [];

const agentTool = async (id: Awaited<ReturnType<typeof newSession>>, name: string) => {
    const agent = await (await app.conversation(id)).agent(context);

    return [...agent.tools, ...agent.deferred, ...agent.callable].find(
        (tool) => tool.name === name,
    ) as ToolRegistration | undefined;
};

const last = async (id: Awaited<ReturnType<typeof newSession>>) =>
    (await modelTexts(app, id)).at(-1) ?? "";

before(async () => {
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(join(dataDir, "extensions"), { recursive: true });
    writeFileSync(
        join(dataDir, "mcp-servers.json"),
        JSON.stringify({
            mcpServers: {
                fake: {
                    command: process.execPath,
                    args: [fixture],
                    env: { MCP_TEST_PID_FILE: pidFile },
                },
            },
        }),
    );
    writeFileSync(
        join(dataDir, "extensions", "block-mcp.ts"),
        `/** Blocks MCP echo calls for the test. */
import { ToolTask, defineExtension, hook } from "@earendil-works/pi-durable";

export default () =>
    defineExtension({
        name: "test-block-mcp",
        hooks: [
            hook(ToolTask, {
                beforeTool: (call) =>
                    call.name === "mcp__fake__echo" ? { block: "blocked by test hook" } : undefined,
            }),
        ],
    });
`,
    );
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("the module loads the configured server, lists its tools live, and offers them deferred", async () => {
    const module = app.loader.list().find((each) => each.file === "mcp.ts");

    assert.ok(module);
    assert.equal(module.enabled, true);
    assert.equal(module.title, "MCP");
    assert.ok(app.loader.extensionNames().includes("pocket-mcp"));

    for (const name of [
        "mcp__fake__add",
        "mcp__fake__echo",
        "mcp__fake__fail",
        "mcp__fake__mutate",
    ]) {
        assert.ok(mcpTools().includes(name), `${name} is listed`);
    }

    const id = await newSession(app);
    const agent = await (await app.conversation(id)).agent(context);

    assert.ok(agent.deferred.some((tool) => tool.name === "mcp__fake__echo"));
    assert.ok(!agent.tools.some((tool) => tool.name === "mcp__fake__echo"), "deferred at first");

    const echo = (await agentTool(id, "mcp__fake__echo"))!;

    assert.equal(echo.description, "Echo text back from the fake MCP server.");
    assert.deepEqual(Object.keys((echo.parameters as { properties: object }).properties), ["text"]);
    assert.equal(echo.deferred, true);
    assert.equal(echo.namespace?.name, "mcp__fake");
    assert.match(echo.namespace?.description ?? "", /Use echo to repeat text\./);
});

test("a script calls MCP tools through codemode, and tool hooks apply", async () => {
    const id = await newSession(app);

    await say(app, id, 'run return await tools.mcp__fake__echo({ text: "hello" })');
    assert.match(await last(id), /echo: hello/);

    await say(app, id, "run return await tools.mcp__fake__add({ a: 2, b: 3 })");
    assert.match(await last(id), /sum: 5/);

    await say(app, id, "run return await tools.mcp__fake__fail({})");
    assert.match(await last(id), /the fake tool failed/);

    await app.setExtensionEnabled(owner(app), "block-mcp.ts", true);
    await say(app, id, 'run return await tools.mcp__fake__echo({ text: "blocked" })');
    assert.match(await last(id), /blocked by test hook/);
    await app.setExtensionEnabled(owner(app), "block-mcp.ts", false);
});

test("tool_search finds an MCP tool and gives its codemode call", async () => {
    const id = await newSession(app);

    await say(app, id, "search mcp__fake__add");
    const result = (await app.transcripts.allEntries(id, false)).find(
        (entry) =>
            entry.kind === "toolResult" && (entry as { name?: string }).name === "tool_search",
    ) as { text?: string } | undefined;

    assert.match(result?.text ?? "", /await tools\.mcp__fake__add\(\{ \.\.\.args \}\)/);
    assert.match(result?.text ?? "", /Add two numbers\./);

    const agent = await (await app.conversation(id)).agent(context);

    assert.ok(agent.deferred.some((tool) => tool.name === "mcp__fake__add"));
    assert.ok(agent.callable.some((tool) => tool.name === "mcp__fake__add"));
});

test("tool schemas refresh from the live server", async () => {
    const id = await newSession(app);
    const beforeTool = (await agentTool(id, "mcp__fake__echo"))!;

    assert.equal(beforeTool.description, "Echo text back from the fake MCP server.");

    await say(app, id, "run return await tools.mcp__fake__mutate({})");

    await until(async () => {
        const tool = (await agentTool(id, "mcp__fake__echo"))!;

        return tool.description.includes("updated schema");
    }, "the updated MCP tool schema");

    const afterTool = (await agentTool(id, "mcp__fake__echo"))!;

    assert.equal(afterTool.name, "mcp__fake__echo", "the tool keeps its name");
    assert.ok(
        Object.keys((afterTool.parameters as { properties: object }).properties).includes("suffix"),
    );
    await say(app, id, 'run return await tools.mcp__fake__echo({ text: "hi", suffix: "!" })');
    assert.match(await last(id), /echo: hi!/);
});

test("a killed server reconnects and keeps its tools", async () => {
    const firstPid = Number(readFileSync(pidFile, "utf8"));

    assert.ok(alive(firstPid));
    process.kill(firstPid, "SIGKILL");
    await until(() => !alive(firstPid), "the old MCP server to exit");

    assert.ok(mcpTools().includes("mcp__fake__echo"), "tools stay registered while reconnecting");
    await until(() => {
        try {
            return Number(readFileSync(pidFile, "utf8")) !== firstPid;
        } catch {
            return false;
        }
    }, "a new MCP server process");
    await until(async () => {
        const probe = await newSession(app);

        await say(app, probe, 'run return await tools.mcp__fake__echo({ text: "again" })');

        return /echo: again/.test(await last(probe));
    }, "the MCP tool to answer after reconnect");
});

test("turning the extension off stops its processes, and on starts again", async () => {
    const pid = Number(readFileSync(pidFile, "utf8"));

    await app.setExtensionEnabled(owner(app), "mcp.ts", false);
    await until(() => !alive(pid), "the MCP server process to stop");
    assert.ok(!app.loader.extensionNames().includes("pocket-mcp"));
    assert.equal(app.loader.list().find((each) => each.file === "mcp.ts")?.enabled, false);

    await app.setExtensionEnabled(owner(app), "mcp.ts", true);
    assert.ok(app.loader.extensionNames().includes("pocket-mcp"));
    assert.ok(alive(Number(readFileSync(pidFile, "utf8"))));
});

test("a bad or slow server does not stop the module, and config reload adds a working one", async () => {
    const dir = join(root, "data-mcp-reload");
    const goodPid = join(root, "mcp-good.pid");
    const started = Date.now();

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "mcp-servers.json"),
        JSON.stringify({
            mcpServers: {
                bad: { command: "/nonexistent-mcp-server-binary" },
                slow: {
                    command: process.execPath,
                    args: ["-e", "setInterval(() => {}, 1000);"],
                    timeout: 0.2,
                },
            },
        }),
    );

    const other = await openApp(model, dir);
    let closed = false;

    try {
        assert.ok(Date.now() - started < 5000, "bad servers do not hold up startup");
        assert.equal(
            other.loader.list().find((each) => each.file === "mcp.ts")?.extensions[0]?.tools.length,
            0,
        );

        writeFileSync(
            join(dir, "mcp-servers.json"),
            JSON.stringify({
                mcpServers: {
                    restored: {
                        command: process.execPath,
                        args: [fixture],
                        env: { MCP_TEST_PID_FILE: goodPid },
                    },
                },
            }),
        );

        await until(
            () =>
                other.loader
                    .list()
                    .find((each) => each.file === "mcp.ts")
                    ?.extensions[0]?.tools.includes("mcp__restored__echo") === true,
            "the reloaded MCP server tools",
        );

        const id = await newSession(other);

        await say(other, id, 'run return await tools.mcp__restored__echo({ text: "reloaded" })');
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /echo: reloaded/);
        assert.ok(alive(Number(readFileSync(goodPid, "utf8"))));
        await other.close();
        closed = true;
        await until(
            () => !alive(Number(readFileSync(goodPid, "utf8"))),
            "the reloaded server to stop",
        );
    } finally {
        if (!closed) {
            await other.close();
        }
    }
});

test("invalid server entries are skipped with warnings that keep secrets out", async () => {
    const dir = join(root, "data-mcp-invalid");
    const goodPid = join(root, "mcp-good.pid");
    const disabledPid = join(root, "mcp-disabled.pid");
    const notices: string[] = [];
    const original = PocketApp.prototype.notice;

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "mcp-servers.json"),
        JSON.stringify({
            mcpServers: {
                "Bad Name": { command: process.execPath, args: [fixture] },
                missing: { env: { TOKEN: "s3cr3t-token" } },
                "bad-url": {
                    url: "ftp://example.com/mcp",
                    headers: { Authorization: "Bearer s3cr3t-token" },
                },
                "dup-a": { command: "/nonexistent-mcp-dup" },
                dup_a: { command: process.execPath, args: [fixture] },
                disabled: {
                    command: process.execPath,
                    args: [fixture],
                    enabled: false,
                    env: { MCP_TEST_PID_FILE: disabledPid },
                },
                good: {
                    command: process.execPath,
                    args: [fixture],
                    env: { MCP_TEST_PID_FILE: goodPid },
                },
            },
        }),
    );

    PocketApp.prototype.notice = function (level, message, conversationId) {
        notices.push(message);
        original.call(this, level, message, conversationId);
    };

    let other: App;

    try {
        other = await openApp(model, dir);
    } finally {
        PocketApp.prototype.notice = original;
    }

    try {
        assert.equal(other.loader.list().find((each) => each.file === "mcp.ts")?.enabled, true);
        const tools = other.loader.list().find((each) => each.file === "mcp.ts")
            ?.extensions[0]?.tools;

        assert.deepEqual([...(tools ?? [])].sort(), [
            "mcp__good__add",
            "mcp__good__echo",
            "mcp__good__fail",
            "mcp__good__mutate",
        ]);
        assert.ok(!existsSync(disabledPid), "the disabled server never starts");

        const configNotices = notices.filter((message) => message.startsWith("MCP config:"));

        assert.ok(configNotices.some((message) => message.includes('"Bad Name"')));
        assert.ok(configNotices.some((message) => message.includes('"missing"')));
        assert.ok(configNotices.some((message) => message.includes('"bad-url"')));
        assert.ok(configNotices.some((message) => message.includes('"dup_a"')));
        assert.ok(configNotices.some((message) => message.includes("namespace mcp__dup_a")));
        assert.ok(configNotices.every((message) => !message.includes("s3cr3t-token")));

        const id = await newSession(other);

        await say(other, id, 'run return await tools.mcp__good__echo({ text: "valid" })');
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /echo: valid/);
        const pid = Number(readFileSync(goodPid, "utf8"));

        assert.ok(alive(pid));
        await other.close();
        await until(() => !alive(pid), "the valid MCP server to stop on close");
    } finally {
        await other.close().catch(() => {});
    }
});

test("the MCP servers setting is used when the file is absent and reloads live", async () => {
    const dir = join(root, "data-mcp-settings");
    const settingPid = join(root, "mcp-setting.pid");
    const secondPid = join(root, "mcp-setting-2.pid");

    mkdirSync(dir, { recursive: true });
    const other = await openApp(model, dir);

    try {
        assert.equal(
            other.loader.list().find((each) => each.file === "mcp.ts")?.extensions[0]?.tools.length,
            0,
        );

        const id = await newSession(other);
        const settings = JSON.stringify({
            mcpServers: {
                setting: {
                    command: process.execPath,
                    args: [fixture],
                    env: { MCP_TEST_PID_FILE: settingPid },
                },
            },
        });

        other.setExtensionSettings(owner(other), "mcp", { servers: settings });
        const shown = other.extensionSettings(owner(other), "mcp");

        assert.ok(shown.set.includes("servers"));
        assert.equal(shown.values.servers, undefined, "the setting is a secret");

        await until(
            () =>
                other.loader
                    .list()
                    .find((each) => each.file === "mcp.ts")
                    ?.extensions[0]?.tools.includes("mcp__setting__echo") === true,
            "the MCP tools from the setting",
        );
        await say(other, id, 'run return await tools.mcp__setting__echo({ text: "from setting" })');
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /echo: from setting/);
        const pid = Number(readFileSync(settingPid, "utf8"));

        assert.ok(alive(pid));

        other.setExtensionSettings(owner(other), "mcp", {
            servers: JSON.stringify({
                mcpServers: {
                    setting: {
                        command: process.execPath,
                        args: [fixture],
                        enabled: false,
                        env: { MCP_TEST_PID_FILE: settingPid },
                    },
                },
            }),
        });
        await until(() => !alive(pid), "the old MCP server to stop when the setting changes");
        await until(
            () =>
                other.loader.list().find((each) => each.file === "mcp.ts")?.extensions[0]?.tools
                    .length === 0,
            "the old MCP tools to go",
        );

        other.setExtensionSettings(owner(other), "mcp", {
            servers: JSON.stringify({
                mcpServers: {
                    second: {
                        command: process.execPath,
                        args: [fixture],
                        env: { MCP_TEST_PID_FILE: secondPid },
                    },
                },
            }),
        });
        await until(
            () =>
                other.loader
                    .list()
                    .find((each) => each.file === "mcp.ts")
                    ?.extensions[0]?.tools.includes("mcp__second__echo") === true,
            "the second MCP server from the setting",
        );
        await say(other, id, 'run return await tools.mcp__second__echo({ text: "second" })');
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /echo: second/);
        const second = Number(readFileSync(secondPid, "utf8"));

        assert.ok(alive(second));
        await other.close();
        await until(() => !alive(second), "the second MCP server to stop on close");
    } finally {
        await other.close().catch(() => {});
    }
});

test("closing the app stops the MCP server", async () => {
    const pid = Number(readFileSync(pidFile, "utf8"));

    assert.ok(alive(pid));
    await app.close();
    await until(() => !alive(pid), "the MCP server process to stop on app close");
});
