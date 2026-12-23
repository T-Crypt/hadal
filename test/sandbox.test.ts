// General sandbox mode (`sandbox.ts`, `extensions/sandbox.ts`): local shell and codemode commands run under
// bubblewrap in read-only, workspace-write (default), and full-access modes, with the network off by default in the
// restricted modes. The real bubblewrap tests skip where bubblewrap is not installed; the fallback tests always run.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { ConversationId } from "@earendil-works/pi-durable";
import { PocketApp } from "../src/server/app.ts";
import { FolderLocks, lockEnv } from "../src/server/folder-lock.ts";
import { Sandbox } from "../src/server/sandbox.ts";
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    home,
    lastText,
    loadTools,
    newSession,
    owner,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";

const contextValue = BACKGROUND_CONTEXT;
const bwrap = ["/usr/bin/bwrap", "/bin/bwrap"].find((path) => existsSync(path));
const skip = bwrap === undefined ? "bubblewrap is not installed" : false;
const created = new Set<string>();
const runtimeDir = `/run/user/${process.getuid?.() ?? 0}`;
const runtimeUsable = (() => {
    try {
        return statSync(runtimeDir).uid === process.getuid?.();
    } catch {
        return false;
    }
})();

function place() {
    const base = mkdtempSync(join(tmpdir(), "hadal-sandbox-case-"));

    created.add(base);

    const workspace = join(base, "workspace");
    const outside = join(base, "outside");
    const dataDir = join(base, "data");
    const homeDir = join(base, "home");

    mkdirSync(workspace);
    mkdirSync(outside);
    mkdirSync(dataDir);
    mkdirSync(homeDir);
    writeFileSync(join(workspace, "inside.txt"), "inside\n");
    writeFileSync(join(outside, "outside.txt"), "outside\n");

    return { base, workspace, outside, dataDir, homeDir };
}

after(() => {
    for (const path of created) {
        rmSync(path, { recursive: true, force: true });
    }

    cleanUp();
});

async function run(
    env: ReturnType<typeof lockEnv>,
    command: string,
    cwd: string,
): Promise<{ ok: boolean; code: number; error?: string; text: string }> {
    let text = "";
    const result = await env.exec(
        command,
        {
            cwd,
            timeout: 15,
            onOutput: (chunk) => {
                text += chunk;
            },
        },
        contextValue,
    );

    return {
        ok: result.ok,
        code: result.ok ? result.value.exitCode : -1,
        ...(result.ok ? {} : { error: result.error.message }),
        text,
    };
}

async function listener(): Promise<{ port: number; hits: () => number; close: () => void }> {
    let hits = 0;
    const server = createServer((_request, response) => {
        hits++;
        response.end("pong");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    return {
        port: (server.address() as { port: number }).port,
        hits: () => hits,
        close: () => {
            server.closeAllConnections();
            server.close();
        },
    };
}

function fetchCommand(port: number): string {
    const url = `http://127.0.0.1:${port}/`;

    return `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
        `fetch(${JSON.stringify(url)}).then(async (r) => console.log("NET:" + (await r.text()))).catch((error) => { console.error("NETFAIL:" + String(error.cause?.code ?? error.message)); process.exit(1); })`,
    )}`;
}

function shellEnv(placeDir: ReturnType<typeof place>, sandbox: Sandbox, locks?: FolderLocks) {
    const locksValue =
        locks ??
        new FolderLocks({
            dataDir: placeDir.dataDir,
            home: placeDir.homeDir,
            ...(sandbox.bwrap === undefined ? { bwrap: null } : { bwrap: sandbox.bwrap }),
        });

    return {
        locks: locksValue,
        env: lockEnv(
            new NodeExecutionEnv({ cwd: placeDir.workspace }),
            locksValue,
            () => placeDir.workspace,
            undefined,
            undefined,
            sandbox,
        ),
    };
}

test(
    "workspace-write (default): workspace and private temp are writable, everything else is read-only, network off",
    { skip },
    async () => {
        const dir = place();
        const sandbox = new Sandbox();

        sandbox.set({ mode: "workspace-write", network: false });

        const net = await listener();

        after(net.close);

        const { env } = shellEnv(dir, sandbox);

        try {
            const read = await run(
                env,
                `cat inside.txt; cat ${dir.outside}/outside.txt`,
                dir.workspace,
            );

            assert.equal(read.ok, true);
            assert.equal(read.text, "inside\noutside\n", "reads inside and outside work");

            const inside = await run(
                env,
                "echo changed > inside.txt && cat inside.txt",
                dir.workspace,
            );

            assert.equal(inside.ok, true);
            assert.equal(inside.text, "changed\n");
            assert.equal(readFileSync(join(dir.workspace, "inside.txt"), "utf8"), "changed\n");

            const outside = await run(
                env,
                `echo no > ${dir.outside}/outside.txt; echo status=$?`,
                dir.workspace,
            );

            assert.match(outside.text, /Read-only file system|Permission denied/i);
            assert.equal(readFileSync(join(dir.outside, "outside.txt"), "utf8"), "outside\n");

            const relative = await run(
                env,
                `echo no > ../outside/relative.txt; echo status=$?`,
                dir.workspace,
            );

            assert.match(relative.text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(join(dir.outside, "relative.txt")), false);

            symlinkSync(dir.outside, join(dir.workspace, "exit-link"));

            const symlink = await run(
                env,
                `echo no > exit-link/link.txt; echo status=$?; cat exit-link/outside.txt`,
                dir.workspace,
            );

            assert.match(symlink.text, /Read-only file system|Permission denied/i);
            assert.match(symlink.text, /outside\n$/, "reading through a symlink still works");
            assert.equal(existsSync(join(dir.outside, "link.txt")), false);

            const directTmp = join(tmpdir(), `hadal-sandbox-direct-${process.pid}`);

            const tmp = await run(
                env,
                `echo no > ${directTmp}; echo status=$?; echo ok > "$TMPDIR/private.txt" && cat "$TMPDIR/private.txt"; printf 'TMP=%s\\n' "$TMPDIR"`,
                dir.workspace,
            );

            assert.match(tmp.text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(directTmp), false, "host /tmp stays read-only");
            assert.match(tmp.text, /^ok$/m);

            const tmpLine = tmp.text.split("\n").find((line) => line.startsWith("TMP="));
            const tempDir = tmpLine!.slice(4);

            assert.match(tempDir, /^\/tmp\/hadal-sandbox-/);
            assert.equal(existsSync(tempDir), true);
            assert.deepEqual(
                readdirSync(tempDir),
                [],
                "writes in the private temp never reach the host",
            );

            const network = await run(env, fetchCommand(net.port), dir.workspace);

            assert.notEqual(network.code, 0);
            assert.doesNotMatch(network.text, /NET:pong/);
            assert.equal(net.hits(), 0, "the network namespace never reached the listener");

            const inherited = await run(
                env,
                `(echo child > ${dir.outside}/child.txt; echo childstatus=$?) & wait`,
                dir.workspace,
            );

            assert.match(inherited.text, /Read-only file system|Permission denied/i);
            assert.match(inherited.text, /childstatus=1/);
            assert.equal(existsSync(join(dir.outside, "child.txt")), false);

            const cleared = await run(
                env,
                'if [ -z "${SSH_AUTH_SOCK:-}" ] && [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ] && [ -z "${XDG_RUNTIME_DIR:-}" ] && [ -z "${TMUX:-}" ]; then echo clean; fi; touch /run/user/$(id -u)/hadal-sandbox-check 2>&1 || echo runtime-ro',
                dir.workspace,
            );

            assert.match(
                cleared.text,
                /^clean$/m,
                "host agent and session bus variables are unset",
            );

            if (existsSync(`/run/user/${process.getuid?.() ?? 0}`)) {
                assert.match(cleared.text, /runtime-ro/, "the runtime folder is masked read-only");
                assert.equal(
                    existsSync(`/run/user/${process.getuid?.() ?? 0}/hadal-sandbox-check`),
                    false,
                );
            }

            const namespaces = await run(
                env,
                "readlink /proc/self/ns/pid; readlink /proc/self/ns/net; readlink /proc/self/ns/user; readlink /proc/self/ns/mnt",
                dir.workspace,
            );
            const lines = namespaces.text.trim().split("\n");

            assert.notEqual(lines[0], readlinkSync("/proc/self/ns/pid"), "own PID namespace");
            assert.notEqual(lines[1], readlinkSync("/proc/self/ns/net"), "own network namespace");
            assert.notEqual(lines[2], readlinkSync("/proc/self/ns/user"), "own user namespace");
            assert.notEqual(lines[3], readlinkSync("/proc/self/ns/mnt"), "own mount namespace");
        } finally {
            sandbox.close();
        }
    },
);

test("read-only: reads work, no filesystem writes, network off", { skip }, async () => {
    const dir = place();
    const sandbox = new Sandbox();

    sandbox.set({ mode: "read-only", network: false });

    const net = await listener();

    after(net.close);

    const { env } = shellEnv(dir, sandbox);

    try {
        const read = await run(
            env,
            `cat inside.txt; cat ${dir.outside}/outside.txt`,
            dir.workspace,
        );

        assert.equal(read.ok, true);
        assert.equal(read.text, "inside\noutside\n");

        const inside = await run(env, "echo no > inside.txt; echo status=$?", dir.workspace);

        assert.match(inside.text, /Read-only file system|Permission denied/i);
        assert.equal(readFileSync(join(dir.workspace, "inside.txt"), "utf8"), "inside\n");

        const outside = await run(
            env,
            `echo no > ${dir.outside}/outside.txt; echo status=$?`,
            dir.workspace,
        );

        assert.match(outside.text, /Read-only file system|Permission denied/i);
        assert.equal(readFileSync(join(dir.outside, "outside.txt"), "utf8"), "outside\n");

        const temp = await run(
            env,
            `echo no > /tmp/hadal-sandbox-ro-${process.pid}; echo temp=$?; echo no > /dev/shm/hadal-sandbox-ro; echo shm=$?`,
            dir.workspace,
        );

        assert.match(temp.text, /Read-only file system|Permission denied/i);
        assert.equal(existsSync(`/tmp/hadal-sandbox-ro-${process.pid}`), false);
        assert.match(temp.text, /temp=1/);
        assert.match(temp.text, /shm=1/);

        const network = await run(env, fetchCommand(net.port), dir.workspace);

        assert.notEqual(network.code, 0);
        assert.doesNotMatch(network.text, /NET:pong/);
        assert.equal(net.hits(), 0);
    } finally {
        sandbox.close();
    }
});

test(
    "Allow network keeps the filesystem limits and lets restricted modes reach the network",
    { skip },
    async () => {
        const dir = place();
        const sandbox = new Sandbox();

        sandbox.set({ mode: "workspace-write", network: true });

        const net = await listener();

        after(net.close);

        const { env } = shellEnv(dir, sandbox);

        try {
            const network = await run(env, fetchCommand(net.port), dir.workspace);

            assert.equal(network.code, 0, network.text);
            assert.match(network.text, /NET:pong/);
            assert.ok(net.hits() > 0);

            const outside = await run(
                env,
                `echo no > ${dir.outside}/outside.txt; echo status=$?`,
                dir.workspace,
            );

            assert.match(outside.text, /Read-only file system|Permission denied/i);
            assert.equal(readFileSync(join(dir.outside, "outside.txt"), "utf8"), "outside\n");

            sandbox.set({ mode: "read-only", network: true });

            const readNet = await run(env, fetchCommand(net.port), dir.workspace);

            assert.equal(readNet.code, 0, readNet.text);
            assert.match(readNet.text, /NET:pong/);

            const inside = await run(env, "echo no > inside.txt; echo status=$?", dir.workspace);

            assert.match(inside.text, /Read-only file system|Permission denied/i);
        } finally {
            sandbox.close();
        }
    },
);

test(
    "full access runs without bubblewrap, allows writes outside and the network",
    { skip },
    async () => {
        const dir = place();
        const sandbox = new Sandbox({ bwrap: null });

        sandbox.set({ mode: "full-access", network: false });

        const net = await listener();

        after(net.close);

        const { env } = shellEnv(dir, sandbox);

        try {
            const write = await run(
                env,
                `echo full > ${dir.outside}/full.txt && cat ${dir.outside}/full.txt`,
                dir.workspace,
            );

            assert.equal(write.ok, true, write.error);
            assert.equal(write.code, 0);
            assert.equal(readFileSync(join(dir.outside, "full.txt"), "utf8"), "full\n");

            const network = await run(env, fetchCommand(net.port), dir.workspace);

            assert.equal(network.code, 0, network.text);
            assert.match(network.text, /NET:pong/);
        } finally {
            sandbox.close();
        }
    },
);

test(
    "a socket inside the masked runtime directory does not break bubblewrap startup",
    { skip: skip || !runtimeUsable },
    () => {
        const socketPath = join(runtimeDir, `hadal-sandbox-bus-${process.pid}`);
        const previous = process.env.DBUS_SESSION_BUS_ADDRESS;
        const sandbox = new Sandbox();

        writeFileSync(socketPath, "");
        process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${socketPath}`;
        sandbox.set({ mode: "workspace-write", network: false });

        try {
            const args = sandbox.args(sandbox.policy()!, { workspace: process.cwd() });

            assert.equal(args.includes(socketPath), false, "the masked directory already hides it");

            const result = spawnSync(sandbox.bwrap!, [...args, "--", "true"], {
                encoding: "utf8",
            });

            assert.equal(result.status, 0, result.stderr);
        } finally {
            if (previous === undefined) {
                delete process.env.DBUS_SESSION_BUS_ADDRESS;
            } else {
                process.env.DBUS_SESSION_BUS_ADDRESS = previous;
            }

            rmSync(socketPath, { force: true });
            sandbox.close();
        }
    },
);

test("without bubblewrap a restricted mode warns on every command, runs as before, and warns again after a change", async () => {
    const dir = place();
    const logs: string[] = [];
    const notices: string[] = [];
    const sandbox = new Sandbox({
        bwrap: null,
        log: (line) => logs.push(line),
        notify: (message) => notices.push(message),
    });
    const warnings = (list: string[]) =>
        list.filter((line) => /bubblewrap \(bwrap\) is not installed/.test(line));

    const stop = sandbox.set({ mode: "workspace-write", network: false });

    assert.equal(warnings(notices).length, 1, "the setting change warns the owner");
    assert.equal(warnings(logs).length, 1);

    const { env } = shellEnv(dir, sandbox);

    try {
        const first = await run(
            env,
            `echo one > ${dir.outside}/fallback-one.txt; echo status=$?`,
            dir.workspace,
        );

        assert.equal(first.ok, true, first.error);
        assert.equal(readFileSync(join(dir.outside, "fallback-one.txt"), "utf8"), "one\n");
        assert.equal(warnings(logs).length, 2, "the command logs the fallback warning");

        const second = await run(
            env,
            `echo two > ${dir.outside}/fallback-two.txt; echo status=$?`,
            dir.workspace,
        );

        assert.equal(second.code, 0);
        assert.equal(warnings(logs).length, 3, "a second command warns again, not once ever");
        assert.equal(warnings(notices).length, 1, "the owner was told once for this setting");

        stop();

        const next = sandbox.set({ mode: "read-only", network: false });

        assert.equal(warnings(notices).length, 2, "a new restricted setting warns again");
        assert.equal(warnings(logs).length, 4);

        const inside = await run(
            env,
            `echo three > ${dir.workspace}/fallback-inside.txt; echo status=$?`,
            dir.workspace,
        );

        assert.equal(inside.code, 0, "without bubblewrap commands run as before");
        assert.equal(
            readFileSync(join(dir.workspace, "fallback-inside.txt"), "utf8").trim(),
            "three",
        );
        assert.equal(warnings(logs).length, 5);

        next();
        sandbox.set({ mode: "full-access", network: false });

        const full = await run(env, "echo four", dir.workspace);

        assert.equal(full.code, 0);
        assert.equal(warnings(logs).length, 5, "full access needs no bubblewrap and warns nothing");
    } finally {
        sandbox.close();
    }
});

test(
    "folder locks and the general sandbox compose: the lock still hides, and its no-bwrap refusal wins",
    { skip },
    async () => {
        const dir = place();
        const vault = join(dir.base, "vault");

        mkdirSync(vault);
        writeFileSync(join(vault, "secret.md"), "the secret\n");

        const sandbox = new Sandbox();

        sandbox.set({ mode: "workspace-write", network: false });

        const locks = new FolderLocks({
            dataDir: dir.dataDir,
            home: dir.homeDir,
            bwrap: sandbox.bwrap ?? null,
        });

        locks.lock(vault);

        const blind = lockEnv(
            new NodeExecutionEnv({ cwd: dir.workspace }),
            locks,
            () => dir.workspace,
            () => () => false,
            undefined,
            sandbox,
        );

        try {
            const hidden = await run(
                blind,
                `cat ${vault}/secret.md; ls -A ${vault} | wc -l`,
                dir.workspace,
            );

            assert.doesNotMatch(hidden.text, /the secret/);
            assert.match(hidden.text, /^0$/m, "the locked folder is empty in the sandbox");

            const inside = await run(
                blind,
                `echo ok > ${dir.workspace}/lock-workspace.txt && cat ${dir.workspace}/lock-workspace.txt; echo no > ${dir.outside}/lock-outside.txt; echo status=$?`,
                dir.workspace,
            );

            assert.match(inside.text, /^ok$/m, "the workspace is writable beside the lock");
            assert.match(inside.text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(join(dir.outside, "lock-outside.txt")), false);

            const allowed = lockEnv(
                new NodeExecutionEnv({ cwd: vault }),
                locks,
                () => vault,
                () => () => true,
                undefined,
                sandbox,
            );
            const kept = await run(allowed, "echo kept > kept.txt; echo status=$?", vault);

            assert.equal(kept.code, 0);
            assert.equal(readFileSync(join(vault, "kept.txt"), "utf8"), "kept\n");

            const lockFile = await run(
                allowed,
                `echo '{}' > ${dir.dataDir}/folder-locks.json; echo status=$?`,
                vault,
            );

            assert.match(lockFile.text, /Read-only file system|Permission denied/i);
            assert.match(readFileSync(join(dir.dataDir, "folder-locks.json"), "utf8"), /vault/);

            sandbox.set({ mode: "read-only", network: false });

            const readonlyHidden = await run(
                blind,
                `cat ${vault}/secret.md; echo no > ${dir.workspace}/ro-write.txt; echo ws=$?; mkdir ${vault}/made; echo vault=$?`,
                dir.workspace,
            );

            assert.doesNotMatch(readonlyHidden.text, /the secret/);
            assert.match(readonlyHidden.text, /ws=1/);
            assert.match(readonlyHidden.text, /vault=1/);
        } finally {
            sandbox.close();
        }

        // Without bubblewrap, the folder lock's refusal is not weakened by the general sandbox's fallback warning.
        const logs: string[] = [];
        const missing = new Sandbox({
            bwrap: null,
            log: (line) => logs.push(line),
            notify: () => {},
        });

        missing.set({ mode: "workspace-write", network: false });

        const locksMissing = new FolderLocks({
            dataDir: dir.dataDir,
            home: dir.homeDir,
            bwrap: null,
        });
        const blindMissing = lockEnv(
            new NodeExecutionEnv({ cwd: dir.workspace }),
            locksMissing,
            () => dir.workspace,
            () => () => false,
            undefined,
            missing,
        );

        try {
            const refused = await run(
                blindMissing,
                `echo never > ${dir.workspace}/never.txt`,
                dir.workspace,
            );

            assert.equal(refused.ok, false);
            assert.match(
                refused.error ?? "",
                /folder is locked and bubblewrap \(bwrap\) is not installed/,
            );
            assert.equal(existsSync(join(dir.workspace, "never.txt")), false);
        } finally {
            missing.close();
        }
    },
);

async function openSandboxApp(options: {
    bwrap?: string | null;
    log?: (line: string) => void;
    route?: FauxResponseStep;
}): Promise<App> {
    const dataDir = mkdtempSync(join(root, "sandbox-data-"));

    created.add(dataDir);

    const model = scriptedModel(options.route);

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: options.log ?? (() => {}),
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
        ...(options.bwrap === undefined ? {} : { sandboxBwrap: options.bwrap }),
    });
}

async function resultsText(app: App, id: ConversationId): Promise<string[]> {
    const view = await (await app.harness.conversation(id, context))!.context(context);

    return view.messages
        .filter((message) => message.role === "toolResult")
        .map((message) => {
            const content = message.content as unknown;

            if (typeof content === "string") {
                return content;
            }

            return (content as { type: string; text?: string }[])
                .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
                .join("\n");
        });
}

test(
    "the sandbox module is registered with its settings, and changes apply on the next call",
    { skip },
    async () => {
        const dir = place();
        const app = await openSandboxApp({});

        try {
            const module = app.loader.list().find((each) => each.file === "sandbox.ts");

            assert.ok(module, "sandbox.ts is loaded");
            assert.equal(module.enabled, true);
            assert.equal(module.title, "Sandbox");
            assert.match(module.summary, /^Sandbox mode runs local shell and codemode commands/);
            assert.ok(app.loader.extensionNames().includes("pocket-sandbox"));

            const shown = app.extensionSettings(owner(app), "sandbox");

            assert.deepEqual(shown.values, { mode: "workspace-write", network: false });

            const id = await newSession(app, dir.workspace);
            const env = app.envFor(id);
            const outside = join(dir.outside, "settings-outside.txt");

            const before = await run(env, `echo no > ${outside}; echo status=$?`, dir.workspace);

            assert.match(before.text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(outside), false);

            app.setExtensionSettings(owner(app), "sandbox", { mode: "full-access" });

            const full = await run(env, `echo yes > ${outside} && cat ${outside}`, dir.workspace);

            assert.equal(full.code, 0, full.text);
            assert.equal(readFileSync(outside, "utf8"), "yes\n");

            app.setExtensionSettings(owner(app), "sandbox", { mode: "read-only" });

            const readonly = await run(
                env,
                `echo no > ${dir.workspace}/readonly-file.txt; echo status=$?; echo no > ${outside}; echo out=$?`,
                dir.workspace,
            );

            assert.match(readonly.text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(join(dir.workspace, "readonly-file.txt")), false);
            assert.equal(readFileSync(outside, "utf8"), "yes\n");

            await app.setExtensionEnabled(owner(app), "sandbox.ts", false);
            assert.equal(
                app.loader.list().find((each) => each.file === "sandbox.ts")?.enabled,
                false,
            );
            assert.ok(!app.loader.extensionNames().includes("pocket-sandbox"));

            const off = await run(
                env,
                `echo off > ${dir.workspace}/off-file.txt && echo off > ${outside}`,
                dir.workspace,
            );

            assert.equal(
                off.code,
                0,
                "turning the module off restores the old unsandboxed behavior",
            );
            assert.equal(readFileSync(join(dir.workspace, "off-file.txt"), "utf8").trim(), "off");
            assert.equal(readFileSync(outside, "utf8").trim(), "off");

            await app.setExtensionEnabled(owner(app), "sandbox.ts", true);
            assert.ok(app.loader.extensionNames().includes("pocket-sandbox"));

            const back = await run(env, `echo no > ${outside}; echo status=$?`, dir.workspace);

            assert.match(
                back.text,
                /Read-only file system|Permission denied/i,
                "stored read-only applies again",
            );
        } finally {
            await app.close();
        }
    },
);

test("a codemode script's shell calls are sandboxed too", { skip }, async () => {
    const dir = place();
    const net = await listener();

    after(net.close);

    const outside = join(dir.outside, "codemode-outside.txt");
    const writeCommand = `echo no > ${outside}`;
    const netCommand = fetchCommand(net.port);
    const code = `
let results = [];
for (const command of [${JSON.stringify(writeCommand)}, ${JSON.stringify(netCommand)}]) {
    try {
        results.push("OK:" + await tools.bash({ command }));
    } catch (error) {
        results.push("BLOCKED:" + error.message);
    }
}
return results.join("\\n");
`;

    const route: FauxResponseStep = (request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text.includes("run the script")) {
            return fauxAssistantMessage([fauxToolCall("codemode", { code })], {
                stopReason: "toolUse",
            });
        }

        return fauxAssistantMessage([fauxText("done")]);
    };

    const app = await openSandboxApp({ route });

    try {
        const id = await newSession(app, dir.workspace);

        await loadTools(app, id, "codemode");
        await say(app, id, "run the script");

        await until(async () => (await resultsText(app, id)).length > 0, "the codemode result");

        const results = await resultsText(app, id);
        const text = results.join("\n");

        assert.match(text, /BLOCKED:.*Read-only file system|BLOCKED:.*Permission denied/is);
        assert.match(text, /NETFAIL|fetch failed|Network is unreachable|Connection refused/i);
        assert.doesNotMatch(text, /NET:pong/);
        assert.doesNotMatch(text, /^OK:/m);
        assert.equal(existsSync(outside), false);
        assert.equal(net.hits(), 0);
    } finally {
        await app.close();
    }
});

test(
    "a direct bash tool call is sandboxed and fails outside with the kernel's reason",
    { skip },
    async () => {
        const dir = place();
        const outside = join(dir.outside, "bash-tool-outside.txt");

        const route: FauxResponseStep = (request) => {
            const { role, text } = lastText(request as never);

            if (role === "user" && text.includes("try bash")) {
                return fauxAssistantMessage(
                    [fauxToolCall("bash", { command: `echo no > ${outside}` })],
                    {
                        stopReason: "toolUse",
                    },
                );
            }

            return fauxAssistantMessage([fauxText("done")]);
        };

        const app = await openSandboxApp({ route });

        try {
            const id = await newSession(app, dir.workspace);

            await say(app, id, "try bash here");
            await until(async () => (await resultsText(app, id)).length > 0, "the bash result");

            const text = (await resultsText(app, id)).join("\n");

            assert.match(text, /Read-only file system|Permission denied/i);
            assert.equal(existsSync(outside), false);
        } finally {
            await app.close();
        }
    },
);

test("a background task is sandboxed while its log stays writable", { skip }, async () => {
    const dir = place();
    const app = await openSandboxApp({});
    const outside = join(dir.outside, "background-outside.txt");

    try {
        const id = await newSession(app, dir.workspace);
        const item = await app.background.start(id, {
            command: `echo no > ${outside}`,
            notify: false,
        });

        await until(
            async () =>
                (await app.background.list(id)).find((each) => each.id === item.id)?.status ===
                "exited",
            "the background task to end",
        );

        const ended = (await app.background.list(id)).find((each) => each.id === item.id);
        const read = await app.background.read(id, item.id);

        assert.equal(existsSync(outside), false, "the background task cannot write outside");
        assert.match(read?.text ?? "", /Read-only file system|Permission denied/i);
        assert.equal(ended?.status, "exited");
        assert.equal(ended?.code, 1);
    } finally {
        await app.close();
    }
});

test("without bubblewrap the app logs the warning, shows it to the owner, and runs commands", async () => {
    const dir = place();
    const logs: string[] = [];
    const app = await openSandboxApp({ bwrap: null, log: (line) => logs.push(line) });

    try {
        const warnings = (list: string[]) =>
            list.filter((line) => /bubblewrap \(bwrap\) is not installed/.test(line));

        assert.ok(
            warnings(logs).length > 0,
            "loading the module logs the missing bubblewrap warning",
        );

        const tab = fakeTab(undefined, owner(app));

        await app.attach(tab.client);

        const id = await newSession(app, dir.workspace);
        const env = app.envFor(id);
        const outside = join(dir.outside, "fallback-outside.txt");
        const count = warnings(logs).length;

        const first = await run(env, `echo one > ${outside}; echo status=$?`, dir.workspace);

        assert.equal(first.code, 0, "restricted commands still run without bubblewrap");
        assert.equal(readFileSync(outside, "utf8").trim(), "one");
        assert.ok(warnings(logs).length > count, "every fallback command logs the warning");

        app.setExtensionSettings(owner(app), "sandbox", { mode: "read-only" });

        const notice = tab.events.find(
            (each) =>
                each.event === "notice" &&
                each.data.level === "warning" &&
                /bubblewrap \(bwrap\) is not installed/.test(String(each.data.message)),
        );

        assert.ok(notice, "the owner's tabs show the sandbox warning");

        const second = await run(
            env,
            `echo two > ${dir.workspace}/fallback-app.txt; echo status=$?`,
            dir.workspace,
        );

        assert.equal(second.code, 0, "read-only falls back too");
        assert.equal(readFileSync(join(dir.workspace, "fallback-app.txt"), "utf8").trim(), "two");
    } finally {
        await app.close();
    }
});
