import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { cleanUp, openApp, owner, scriptedModel } from "./helpers.ts";
import type { App } from "./helpers.ts";
import { flags } from "../src/cli/client.ts";
import { parseFrame } from "../src/cli/events.ts";
import {
    contextLabel,
    figures,
    money,
    oneLine,
    shorten,
    statusLine,
    statusWidth,
} from "../src/cli/render.ts";
import { Printer } from "../src/cli/view.ts";

let app: App;

before(async () => {
    app = await openApp(scriptedModel());
});

after(async () => {
    await app.close();
    cleanUp();
});

// ─── The tab protocol's frames ──────────────────────────────────────────

test("an event frame keeps its name and its JSON", () => {
    assert.deepEqual(parseFrame('event: view\ndata: {"full":true}'), {
        name: "view",
        data: { full: true },
    });
});

test("a comment or an empty frame is no event", () => {
    assert.equal(parseFrame(": ping"), undefined);
    assert.equal(parseFrame(""), undefined);
});

test("data lines of one event join with a newline, so a pretty answer survives", () => {
    assert.deepEqual(parseFrame("event: note\ndata: first\ndata: second"), {
        name: "note",
        data: "first\nsecond",
    });
});

test("an unnamed event is a message, as in the protocol", () => {
    assert.deepEqual(parseFrame("data: 1"), { name: "message", data: 1 });
});

// ─── Flags ──────────────────────────────────────────────────────────────

test("the CLI's flags read a session, a prompt, and the leave switch", () => {
    const parsed = flags(["--session", "12", "-p", "say hi", "--leave", "--no-start"]);

    assert.equal(parsed.session, 12);
    assert.equal(parsed.prompt, "say hi");
    assert.equal(parsed.leave, true);
    assert.equal(parsed.start, false);
    assert.equal(parsed.cwd, process.cwd());
});

test("a new session and a list are separate switches", () => {
    const parsed = flags(["--new", "--list"]);

    assert.equal(parsed.fresh, true);
    assert.equal(parsed.list, true);
    assert.equal(parsed.prompt, undefined);
});

// ─── Terminal text ──────────────────────────────────────────────────────

test("oneLine cuts long text and keeps its first line", () => {
    assert.equal(oneLine("first\nsecond"), "first");
    assert.equal(oneLine("a".repeat(30), 10), `${"a".repeat(9)}…`);
});

test("figures shorten thousands for a status line", () => {
    assert.equal(figures(999), "999");
    assert.equal(figures(1234), "1.2k");
});

test("context and cost shorten for a status line", () => {
    assert.equal(contextLabel(1234), "ctx 1.2k");
    assert.equal(contextLabel(12000, 100000), "ctx 12%");
    assert.equal(contextLabel(12000, 100000, true), "ctx ~12%");
    assert.equal(money(0), "$0");
    assert.equal(money(0.00042), "$0.0004");
    assert.equal(money(0.0123), "$0.012");
    assert.equal(money(0.42), "$0.42");
    assert.equal(money(12.5), "$12.50");
    assert.equal(money(123.4), "$123");
    assert.equal(shorten("abcdef", 4), "abc…");
    assert.equal(shorten("abc", 4), "abc");
    assert.equal(shorten("abcdef", 1), "…");
});

test("a status line shows seconds, calls, model, context, cost and lock state", () => {
    const line = statusLine({
        seconds: 12,
        calls: 3,
        model: "faux/faux-1",
        contextTokens: 12000,
        contextWindow: 100000,
        cost: 0.42,
        locked: "local",
    });

    assert.equal(line, "  working 12s · 3 calls · faux/faux-1 · ctx 12% · $0.42 · locked local");
    assert.ok(line.length <= 80);
    assert.equal(
        statusLine({ seconds: 1, calls: 1, locked: true }),
        "  working 1s · 1 call · locked",
    );
    assert.equal(statusLine({ seconds: 1, locked: "anthropic" }), "  working 1s · locked claude");
    assert.equal(statusLine({ seconds: 0 }), "  working 0s");
});

test("a long model shortens to keep every field within 80 columns", () => {
    const line = statusLine({
        seconds: 12,
        calls: 3,
        model: "Halocline-27B-UD-Q4_K_XL",
        contextTokens: 45000,
        contextWindow: 200000,
        cost: 0.42,
        locked: "local",
    });

    assert.equal(line.length, 80);
    assert.equal(
        line,
        "  working 12s · 3 calls · Halocline-27B-UD-Q4_… · ctx 23% · $0.42 · locked local",
    );
});

test("a narrow terminal keeps the most useful status fields", () => {
    const fields = {
        seconds: 12,
        calls: 3,
        model: "Halocline-27B-UD-Q4_K_XL",
        contextTokens: 45000,
        contextWindow: 200000,
        cost: 0.42,
        locked: "local",
    };
    const narrow = statusLine(fields, 48);

    assert.equal(narrow.length, 48);
    assert.equal(narrow, "  working 12s · Halocline-27B-UD… · locked local");
    assert.match(narrow, /Halocline-27B-UD…/);
    assert.match(narrow, /locked local/);
    assert.doesNotMatch(narrow, /ctx|\$|calls/);

    const narrowest = statusLine(fields, 30);

    assert.equal(narrowest, "  working 12s · locked local");
    assert.ok(narrowest.length <= 30);
    assert.ok(statusLine(fields, 10).length <= 10);
    assert.equal(statusLine(fields, 10), "  working…");
});

test("the status width stays within 80 columns and follows a narrower terminal", () => {
    assert.equal(statusWidth(undefined), 80);
    assert.equal(statusWidth(120), 80);
    assert.equal(statusWidth(80), 79);
    assert.equal(statusWidth(40), 39);
    assert.equal(statusWidth(5), 20);
});

test("the printer takes the status fields from the newest view and clears a lock when it lifts", () => {
    const printer = new Printer({ thinking: false, verbose: false, session: 1 });
    const write = process.stdout.write.bind(process.stdout);

    process.stdout.write = (() => true) as typeof process.stdout.write;

    try {
        printer.view({
            conversation: { id: 1, sealed: true, sealedPolicy: { scope: "local" } },
            agent: { modelName: "faux/faux-1", contextWindow: 100000 },
            stats: { cost: 0.42, contextTokens: 12000 },
            live: {
                busy: true,
                tools: [{ callId: "c1", name: "read", status: "running" }],
            },
        });
        const status = printer.status;

        assert.ok(status !== undefined);
        assert.match(status, /^  working \d+s/);
        assert.match(status, /1 call/);
        assert.match(status, /faux\/faux-1/);
        assert.match(status, /ctx 12%/);
        assert.match(status, /\$0\.42/);
        assert.match(status, /locked local/);
        assert.ok(status.length <= 80);

        printer.view({
            conversation: { id: 1 },
            live: { busy: true, tools: [] },
        });
        assert.doesNotMatch(printer.status ?? "", /locked/);
        assert.doesNotMatch(printer.status ?? "", /call/);
    } finally {
        process.stdout.write = write;
    }
});

// ─── What a view draws ──────────────────────────────────────────────────

test("a view draws each entry once, in order, and says what a tool call did", () => {
    const written: string[] = [];
    const write = process.stdout.write.bind(process.stdout);

    process.stdout.write = ((chunk: string | Uint8Array) => {
        written.push(String(chunk));

        return true;
    }) as typeof process.stdout.write;

    const printer = new Printer({ thinking: false, verbose: false, session: 1 });

    try {
        printer.view({
            entries: [
                { id: 1, kind: "user", text: "read the file" },
                {
                    id: 2,
                    kind: "assistant",
                    blocks: [
                        { type: "text", text: "Reading it." },
                        { type: "toolCall", id: "c1", name: "read", args: { path: "a.ts" } },
                    ],
                },
                { id: 3, kind: "toolResult", callId: "c1", name: "read", text: "", isError: false },
            ],
            live: { busy: false },
        });
        // A view that repeats what the terminal has is not drawn again: this is what a reattach sends.
        printer.view({
            entries: [{ id: 1, kind: "user", text: "read the file" }],
            live: { busy: false },
        });
    } finally {
        process.stdout.write = write;
    }

    const text = written.join("");

    assert.equal(text.match(/read the file/g)?.length, 1);
    assert.match(text, /Reading it\./);
    assert.match(text, /read a\.ts/);
    assert.match(text, /✓ read/);
    assert.equal(printer.answered, true);
    assert.equal(printer.busy, false);
});

test("a failed answer says so, and the printer reports the failure", () => {
    const printer = new Printer({ thinking: false, verbose: false, session: 1 });
    const write = process.stdout.write.bind(process.stdout);

    process.stdout.write = (() => true) as typeof process.stdout.write;

    try {
        printer.view({
            entries: [
                { id: 1, kind: "user", text: "do it" },
                { id: 2, kind: "assistant", blocks: [], error: "Invalid request" },
            ],
            live: { busy: false },
        });
    } finally {
        process.stdout.write = write;
    }

    assert.equal(printer.failed, true);
});

test("an approval is offered once and answered once", () => {
    const printer = new Printer({ thinking: false, verbose: false, session: 1 });
    const write = process.stdout.write.bind(process.stdout);

    process.stdout.write = (() => true) as typeof process.stdout.write;

    try {
        printer.view({
            approvals: [
                { id: "a1", tool: "bash", subject: "rm -rf build", reason: "Deletes a folder" },
            ],
        });
        printer.view({
            approvals: [
                { id: "a1", tool: "bash", subject: "rm -rf build", reason: "Deletes a folder" },
            ],
        });
    } finally {
        process.stdout.write = write;
    }

    assert.equal(printer.approval?.id, "a1");
    assert.equal(printer.takeApproval()?.id, "a1");
    assert.equal(printer.approval, undefined);
});

// ─── The server's side: a terminal session is an ordinary session ───────

test("a session created for the terminal carries client: terminal, and one made in the browser does not", async () => {
    const terminal = await app.commands.createSession(owner(app), {
        cwd: app.defaultCwd,
        client: "terminal",
    });
    const browser = await app.commands.createSession(owner(app), { cwd: app.defaultCwd });

    // What the browser reads is the same list: the field is additive and older rows lack it.
    const listed = app.sessions(owner(app));
    const terminalRow = listed.find((session) => session.id === Number(terminal.id));
    const browserRow = listed.find((session) => session.id === Number(browser.id));

    assert.equal(terminalRow?.client, "terminal");
    assert.equal(browserRow?.client, undefined);
});
