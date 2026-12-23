// LSP diagnostics: a configured stdio language server answers for a file, edits refresh the report, missing or
// unavailable servers return a clear message, and the process stops when the app closes.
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
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

const fixture = join(import.meta.dirname, "fixtures", "lsp-server.mjs");

const route: FauxResponseStep = (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user") {
        const match = /^check (.+)$/.exec(text);

        if (match !== null) {
            return fauxAssistantMessage([fauxToolCall("lsp_diagnostics", { path: match[1]! })], {
                stopReason: "toolUse",
            });
        }
    }

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    return fauxAssistantMessage([fauxText("ok")]);
};

const dataDir = join(root, "data-lsp");
const pidFile = join(root, "lsp.pid");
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

const last = async (id: Awaited<ReturnType<typeof newSession>>) =>
    (await modelTexts(app, id)).at(-1) ?? "";

before(async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
        join(dataDir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                fake: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".txt"],
                    languageId: "plaintext",
                    timeout: 2,
                    env: { LSP_TEST_PID_FILE: pidFile },
                },
            },
        }),
    );
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("the module offers lsp_diagnostics and reports a file's diagnostics", async () => {
    const module = app.loader.list().find((each) => each.file === "lsp.ts");

    assert.ok(module);
    assert.equal(module.enabled, true);
    assert.equal(module.title, "LSP diagnostics");
    assert.ok(app.loader.extensionNames().includes("pocket-lsp"));

    const file = join(work, "sample.txt");

    writeFileSync(file, "const a = 1;\nERROR here\nWARN here\n");
    const id = await newSession(app);
    const agent = await (await app.conversation(id)).agent(context);

    assert.ok(agent.tools.some((tool) => tool.name === "lsp_diagnostics"));

    await say(app, id, "check sample.txt");

    const answer = await last(id);

    assert.match(answer, /2:1 error: Unexpected token ERROR \(fake-lsp\) \[E100\]/);
    assert.match(answer, /3:1 warning: Warning here \(fake-lsp\) \[W100\]/);

    const pid = Number(readFileSync(pidFile, "utf8"));

    assert.ok(alive(pid));

    writeFileSync(file, "const a = 1;\n");
    await say(app, id, "check sample.txt");
    assert.match(await last(id), /No diagnostics for sample\.txt \(fake\)\./);
    assert.equal(
        Number(readFileSync(pidFile, "utf8")),
        pid,
        "the server stays open for the next check",
    );
});

test("a file with no configured server gets a clear message", async () => {
    const id = await newSession(app);

    writeFileSync(join(work, "notes.md"), "ERROR not checked by the fake server\n");
    await say(app, id, "check notes.md");
    assert.match(await last(id), /No language server is configured for \.md files/);
});

test("config reload stops the old server and uses the new config", async () => {
    const oldPid = Number(readFileSync(pidFile, "utf8"));

    writeFileSync(
        join(dataDir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                fake: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".txt", ".log"],
                    timeout: 2,
                    env: { LSP_TEST_PID_FILE: pidFile },
                },
            },
        }),
    );

    await until(() => !alive(oldPid), "the old LSP server to stop");

    const id = await newSession(app);
    const file = join(work, "sample.log");

    writeFileSync(file, "first\nWARN in a log\n");
    await say(app, id, "check sample.log");
    assert.match(await last(id), /2:1 warning: Warning here/);
    assert.ok(alive(Number(readFileSync(pidFile, "utf8"))));
});

test("a hanging server times out and returns a clear message, and its process stops", async () => {
    const dir = join(root, "data-lsp-timeout");
    const hangPidFile = join(root, "lsp-hang.pid");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                hang: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".bad"],
                    timeout: 0.2,
                    env: { LSP_TEST_HANG_INIT: "1", LSP_TEST_PID_FILE: hangPidFile },
                },
            },
        }),
    );

    const other = await openApp(model, dir);
    let closed = false;

    try {
        const id = await newSession(other);

        writeFileSync(join(work, "broken.bad"), "anything\n");
        await say(other, id, "check broken.bad");
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /is unavailable for broken\.bad/);
        await until(
            () => !alive(Number(readFileSync(hangPidFile, "utf8"))),
            "the timed-out server to stop",
        );
        await other.close();
        closed = true;
    } finally {
        if (!closed) {
            await other.close();
        }
    }
});

test("invalid server entries are skipped and the valid one works", async () => {
    const dir = join(root, "data-lsp-invalid");
    const goodPid = join(root, "lsp-good.pid");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                "Bad Name": {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".x"],
                },
                "no-command": { extensions: [".x"] },
                "no-extensions": { command: process.execPath, args: [fixture] },
                "bad-ext": {
                    command: process.execPath,
                    args: [fixture],
                    extensions: ["x"],
                },
                "bad-timeout": {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".x"],
                    timeout: 0,
                },
                disabled: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".x"],
                    enabled: false,
                },
                good: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".ok"],
                    env: { LSP_TEST_PID_FILE: goodPid },
                },
            },
        }),
    );

    const other = await openApp(model, dir);

    try {
        const id = await newSession(other);

        writeFileSync(join(work, "bad.x"), "ERROR ignored\n");
        await say(other, id, "check bad.x");
        assert.match(
            (await modelTexts(other, id)).at(-1) ?? "",
            /No language server is configured for \.x files/,
        );

        writeFileSync(join(work, "good.ok"), "ERROR reported\n");
        await say(other, id, "check good.ok");
        assert.match(
            (await modelTexts(other, id)).at(-1) ?? "",
            /1:1 error: Unexpected token ERROR/,
        );
        const pid = Number(readFileSync(goodPid, "utf8"));

        assert.ok(alive(pid));
        await other.close();
        await until(() => !alive(pid), "the valid LSP server to stop on close");
    } finally {
        await other.close().catch(() => {});
    }
});

test("the LSP servers setting is used when the file is absent and reloads live", async () => {
    const dir = join(root, "data-lsp-settings");
    const settingPid = join(root, "lsp-setting.pid");

    mkdirSync(dir, { recursive: true });
    const other = await openApp(model, dir);

    try {
        const id = await newSession(other);

        writeFileSync(join(work, "setting.txt"), "WARN from the setting\n");
        await say(other, id, "check setting.txt");
        assert.match(
            (await modelTexts(other, id)).at(-1) ?? "",
            /No language server is configured/,
        );

        const settings = JSON.stringify({
            servers: {
                fake: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".txt"],
                    timeout: 2,
                    env: { LSP_TEST_PID_FILE: settingPid },
                },
            },
        });

        other.setExtensionSettings(owner(other), "lsp", { servers: settings });
        const shown = other.extensionSettings(owner(other), "lsp");

        assert.ok(shown.set.includes("servers"));
        assert.equal(shown.values.servers, undefined, "the setting is a secret");

        await until(async () => {
            await say(other, id, "check setting.txt");

            return /Warning here/.test((await modelTexts(other, id)).at(-1) ?? "");
        }, "the LSP server from the setting");
        const pid = Number(readFileSync(settingPid, "utf8"));

        assert.ok(alive(pid));
        other.setExtensionSettings(owner(other), "lsp", { servers: "not json" });
        await until(() => !alive(pid), "the LSP server to stop when the setting changes");
        await say(other, id, "check setting.txt");
        assert.match(
            (await modelTexts(other, id)).at(-1) ?? "",
            /No language server is configured/,
        );
    } finally {
        await other.close();
    }
});

test("a language server that refuses initialization returns a clear message and stops", async () => {
    const dir = join(root, "data-lsp-fail");
    const failPid = join(root, "lsp-fail.pid");

    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                fail: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".fail"],
                    timeout: 2,
                    env: { LSP_TEST_FAIL_INIT: "1", LSP_TEST_PID_FILE: failPid },
                },
            },
        }),
    );

    const other = await openApp(model, dir);

    try {
        const id = await newSession(other);

        writeFileSync(join(work, "refused.fail"), "anything\n");
        await say(other, id, "check refused.fail");
        assert.match(
            (await modelTexts(other, id)).at(-1) ?? "",
            /Language server .* is unavailable for refused\.fail: .*initialization refused/,
        );
        await until(
            () => !alive(Number(readFileSync(failPid, "utf8"))),
            "the failed LSP server to stop",
        );
    } finally {
        await other.close();
    }
});

test("files map by extension, servers start at the nearest root marker, and output is bounded", async () => {
    const dir = join(root, "data-lsp-root");
    const project = join(root, "lsp-project");
    const rootPid = join(root, "lsp-root.pid");
    const infoFile = join(root, "lsp-root.json");

    mkdirSync(join(project, "src", "nested"), { recursive: true });
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(project, "lsp-root.marker"), "");
    writeFileSync(join(project, "src", "nested", "thing.lang"), "WARN mapped\n");
    writeFileSync(
        join(dir, "lsp-servers.json"),
        JSON.stringify({
            servers: {
                lang: {
                    command: process.execPath,
                    args: [fixture],
                    extensions: [".lang"],
                    languageId: "custom-lang",
                    rootMarkers: ["lsp-root.marker"],
                    timeout: 2,
                    env: { LSP_TEST_PID_FILE: rootPid, LSP_TEST_INFO_FILE: infoFile },
                },
            },
        }),
    );

    const other = await openApp(model, dir);
    let closed = false;

    try {
        const id = await newSession(other, project);

        await say(other, id, "check src/nested/thing.lang");
        assert.match((await modelTexts(other, id)).at(-1) ?? "", /Warning here/);

        const info = JSON.parse(readFileSync(infoFile, "utf8")) as {
            rootUri?: string;
            languageId?: string;
        };

        assert.equal(info.rootUri, pathToFileURL(project).href);
        assert.equal(info.languageId, "custom-lang");
        await other.close();
        closed = true;
        await until(
            () => !alive(Number(readFileSync(rootPid, "utf8"))),
            "the rooted LSP server to stop on close",
        );
    } finally {
        if (!closed) {
            await other.close();
        }
    }

    const id = await newSession(app);
    const lines = Array.from({ length: 45 }, (_, index) => `ERROR line ${index + 1}`);

    writeFileSync(join(work, "bounded.txt"), `${lines.join("\n")}\n`);
    await say(app, id, "check bounded.txt");
    const bounded = await last(id);

    assert.match(bounded, /40:1 error: Unexpected token ERROR/);
    assert.doesNotMatch(bounded, /41:1 error/);
    assert.match(bounded, /… 5 more diagnostics not shown\./);

    writeFileSync(join(work, "large.txt"), `ERROR\n${"x".repeat(2_000_000)}`);
    await say(app, id, "check large.txt");
    assert.match(await last(id), /is too large for diagnostics/);

    await say(app, id, "check missing.txt");
    assert.match(await last(id), /Cannot read missing\.txt/);
});

test("turning the LSP module off stops its server, and on offers the tool again", async () => {
    const pid = Number(readFileSync(pidFile, "utf8"));

    assert.ok(alive(pid), "the configured server is running");
    await app.setExtensionEnabled(owner(app), "lsp.ts", false);
    await until(() => !alive(pid), "the LSP server process to stop");
    assert.ok(!app.loader.extensionNames().includes("pocket-lsp"));

    await app.setExtensionEnabled(owner(app), "lsp.ts", true);
    assert.ok(app.loader.extensionNames().includes("pocket-lsp"));
    assert.equal(app.loader.list().find((each) => each.file === "lsp.ts")?.enabled, true);
});

test("closing the app stops the language server", async () => {
    const id = await newSession(app);
    const file = join(work, "last.txt");

    writeFileSync(file, "ok\n");
    await say(app, id, "check last.txt");
    const pid = Number(readFileSync(pidFile, "utf8"));

    assert.ok(alive(pid));
    await app.close();
    await until(() => !alive(pid), "the LSP server process to stop on app close");
});
