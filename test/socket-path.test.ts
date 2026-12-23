// `--socket` path checks: the parser, the folder rules, stale and live sockets, and the socket's mode.
import {
    claimSocket,
    parseSocketPath,
    prepareSocketPath,
    socketArgument,
} from "../src/server/socket-path.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Under the home folder: a socket's folder may not be reached through a symlink or writable by another user.
const root = mkdtempSync(join(realpathSync(homedir()), ".hadal-socket-test-"));

process.on("exit", () => rmSync(root, { recursive: true, force: true }));

const folder = (name: string, mode = 0o750) => {
    const path = join(root, name);

    mkdirSync(path, { recursive: true });
    chmodSync(path, mode);

    return path;
};

test("--socket path parsing refuses empty arguments, relative paths, and overlong paths", () => {
    assert.equal(parseSocketPath(undefined), undefined);
    assert.equal(parseSocketPath(""), undefined);
    assert.equal(parseSocketPath("/run/hadal/hadal.sock"), "/run/hadal/hadal.sock");

    for (const bad of ["hadal.sock", "relative/p.sock", "/tmp/../tmp/p.sock", "/tmp/dir/"]) {
        assert.throws(() => parseSocketPath(bad), /absolute, normalized file path/, bad);
    }

    assert.throws(() => socketArgument(""), /--socket needs a path/);

    const long = `/${"x".repeat(140)}.sock`;

    assert.throws(
        () => parseSocketPath(long),
        (error: unknown) =>
            error instanceof Error &&
            error.message.includes(long) &&
            /bytes long; this system allows \d+ at most/.test(error.message),
    );

    const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

    Object.defineProperty(process, "platform", { value: "win32" });

    try {
        assert.throws(() => parseSocketPath("/tmp/p.sock"), /needs a Unix system/);
    } finally {
        Object.defineProperty(process, "platform", descriptor);
    }
});

test("the socket folder must exist, be real, and stay private to this user", async () => {
    await assert.rejects(
        prepareSocketPath(join(root, "missing", "p.sock")),
        /socket folder .* is not usable/,
    );

    const real = folder("real");
    const link = join(root, "link");

    symlinkSync(real, link);
    await assert.rejects(
        prepareSocketPath(join(link, "p.sock")),
        /must be a real folder, not a symlink/,
    );

    const open = folder("open", 0o770);

    await assert.rejects(
        prepareSocketPath(join(open, "p.sock")),
        /must not be writable by its group or others/,
    );

    const notFolder = join(root, "file");
    const dir = folder("inner");

    writeFileSync(notFolder, "x");
    await assert.rejects(
        prepareSocketPath(join(notFolder, "p.sock")),
        /must be a real folder|not usable/,
    );

    const fileAtPath = join(dir, "file.sock");

    writeFileSync(fileAtPath, "x");
    await assert.rejects(prepareSocketPath(fileAtPath), /is not a socket/);
});

test("a stale socket is replaced, a live one is refused, and claimSocket sets mode 0660", async () => {
    const dir = folder("stale");
    const path = join(dir, "p.sock");
    // What a killed server leaves: a socket file that nothing answers on.
    const left = spawnSync(process.execPath, [
        "-e",
        `require("node:net").createServer().listen(${JSON.stringify(path)}, () => process.exit(0))`,
    ]);

    assert.ok(lstatSync(path).isSocket(), String(left.stderr));
    await prepareSocketPath(path);
    assert.equal(existsSync(path), false, "a stale socket is removed before listen");

    const server = createServer();

    await new Promise<void>((resolve) => server.listen(path, resolve));

    try {
        await assert.rejects(prepareSocketPath(path), /is in use/);
        claimSocket(path);
        assert.equal(lstatSync(path).mode & 0o777, 0o660);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    assert.equal(existsSync(path), false, "closing removes the socket");

    const notSocket = join(dir, "not.sock");

    writeFileSync(notSocket, "x");
    assert.throws(() => claimSocket(notSocket), /not the socket this server made/);
});
