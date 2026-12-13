// `hadal run --json`: one JSON object per line on stdout, the run and its session named, and the last line the exit
// outcome. This runs the real command against an in-process server, so the test covers the path a machine reader takes.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { cleanUp, echo, newSession, openApp, scriptedModel } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { createHandler } from "../src/server/http.ts";
import { JsonFeed } from "../src/cli/json.ts";
import type { FauxResponseFactory } from "@earendil-works/pi-ai";

const BIN = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));

let app: App;
let server: Server;
let url: string;

// The run line comes from a view that sees the run still busy. A fast answer can end before the first view arrives, so
// this model waits: the test then checks the line a machine reader gets, not how fast the runner was.
const slowEcho: FauxResponseFactory = async (context, options, state, model) => {
    await new Promise((resolve) => setTimeout(resolve, 500));

    return (echo as FauxResponseFactory)(context, options, state, model);
};

before(async () => {
    app = await openApp(scriptedModel(slowEcho));
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

/** Run the CLI with `args`, and collect what it wrote. The server is this process, so the child must not block it. */
function run(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child: ChildProcess = spawn(process.execPath, [BIN, ...args], {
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

function lines(stdout: string): Record<string, unknown>[] {
    return stdout
        .trim()
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("run --json prints one JSON object per line and ends with the outcome", async () => {
    const session = await newSession(app);
    const result = await run([
        "run",
        "--json",
        "-p",
        "hello there",
        "--server",
        url,
        "--token",
        app.config.ownerToken,
        "--session",
        String(session),
        "--no-start",
    ]);

    assert.equal(result.status, 0, result.stderr);

    const parsed = lines(result.stdout);
    const started = parsed.find((line) => line.type === "run");

    assert.ok(started, "a run line names the run and its session");
    assert.equal(started.session, Number(session));
    assert.equal(typeof started.run, "number");
    assert.ok(parsed.some((line) => line.type === "step" && line.role === "user"));
    assert.ok(parsed.some((line) => line.type === "usage"));
    const answer = parsed.find((line) => line.type === "answer");

    assert.ok(answer);
    assert.match(String(answer.text), /echo: hello there/);

    const ended = parsed.at(-1);

    assert.equal(ended?.type, "end");
    assert.equal(ended?.exit, 0);
    assert.equal(ended?.outcome, "ok");
});

test("a failed run's last JSON line says so", () => {
    const written: Record<string, unknown>[] = [];
    const feed = new JsonFeed({ session: 7, write: (line) => written.push(line) });

    feed.view({
        entries: [{ id: 1, kind: "user", text: "do it" }],
        live: { busy: true, run: "run-1" },
        stats: { cost: 0.01, contextTokens: 1200 },
        approvals: [],
    });
    feed.sent();
    feed.view({
        entries: [{ id: 2, kind: "assistant", blocks: [], error: "Invalid request" }],
        live: { busy: false, run: "run-1" },
        approvals: [],
    });
    feed.finish(1);

    assert.deepEqual(
        written.map((line) => line.type),
        ["run", "step", "usage", "step", "end"],
    );
    assert.equal(written.at(-1)?.outcome, "failed");
    assert.equal(written.at(-1)?.exit, 1);
});
