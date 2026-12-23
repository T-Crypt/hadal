// SSH hosts keep one master per target. A master that died leaves its socket behind; a new master must
// remove the stale socket, or ssh refuses to multiplex and its -N session stays alive forever.
import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { controlPath, Hosts } from "../src/server/hosts.ts";

test("a stale control socket is removed before a new master opens, and the master is reused", async () => {
    const root = mkdtempSync(join(tmpdir(), "hadal-hosts-master-"));
    const data = join(root, "data");
    const home = join(root, "remote");
    const flag = join(root, "master-ready");
    const log = join(root, "masters.log");
    const fake = join(root, "fake-ssh");
    const target = "tcrypt@gpu.example";
    const socket = controlPath(data, target);

    try {
        mkdirSync(join(data, "hosts"), { recursive: true });
        mkdirSync(home, { recursive: true });
        writeFileSync(socket, "stale socket\n");
        writeFileSync(
            fake,
            [
                "#!/bin/sh",
                'for a in "$@"; do last=$a; done',
                'case " $* " in',
                `*" -O check "*) [ -f '${flag}' ] && exit 0 || exit 1;;`,
                '*" -O exit "*) exit 0;;',
                `*" ControlMaster=yes "*) [ -e '${socket}' ] && exit 9; echo master >> '${log}'; : > '${flag}'; exit 0;;`,
                "esac",
                `cd '${home}' && exec sh -c "$last"`,
            ].join("\n"),
        );
        chmodSync(fake, 0o755);

        const hosts = new Hosts(
            data,
            () => [{ name: "gpu", target, cwd: home, mode: "allow" }],
            fake,
        );
        const env = await hosts.envFor("gpu");

        for (const command of ["echo one", "echo two"]) {
            const result = await env.exec(command, {}, BACKGROUND_CONTEXT);

            assert.equal(result.ok, true);
            assert.equal(result.ok && result.value.exitCode, 0);
        }

        assert.equal(existsSync(socket), false, "the stale socket is gone");
        assert.equal(
            readFileSync(log, "utf8").trim().split("\n").length,
            1,
            "one master was opened, then reused",
        );

        await hosts.close();
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});
