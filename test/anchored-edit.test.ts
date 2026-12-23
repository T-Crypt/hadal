// Anchored edits: the pure engine (line text + 12-character trimmed-line hash, fail closed, atomic multi-edit,
// BOM/CRLF preservation, JS/TS syntax gate), the edit style setting, read hash annotations, and the wrapped
// edit/read tools with read-first, hosts, and Lancet Guard approvals intact.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { ContextView, ConversationId } from "@earendil-works/pi-durable";
import {
    applyAnchoredEdits,
    checkSyntaxJS,
    generateAnchoredDiff,
    hashLine,
    resolveAnchor,
} from "../src/server/anchored-edit.ts";
import {
    ANCHORED_EDIT_DESCRIPTION,
    ANCHORED_READ_NOTE,
    annotateAnchoredRead,
    EDIT_STYLE_SETTING,
    editStyle,
} from "../src/server/extensions/anchored-edit.ts";
import type { HostEntry } from "../src/server/hosts.ts";
import {
    type App,
    cleanUp,
    context,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    work,
} from "./helpers.ts";

const remote = join(root, "anchored-host-home");
const fakeSsh = join(root, "anchored-fake-ssh");
const gpu: HostEntry = {
    name: "gpu",
    target: "tcrypt@gpu.example",
    cwd: remote,
    mode: "allow",
    note: "the GPU box",
};

// --- The pure engine ---------------------------------------------------------------

const GOOD = `export function add(a, b) {\n  return a + b;\n}\n`;

test("line hashes are 12 lowercase hex characters of the trimmed line", () => {
    assert.match(hashLine("const x = 1;"), /^[0-9a-f]{12}$/);
    assert.equal(hashLine("  const x = 1; \t"), hashLine("const x = 1;"));
    assert.equal(hashLine(""), "e3b0c44298fc");
});

test("an anchor resolves uniquely, comparing trimmed text and its hash", () => {
    const hash = hashLine("return a + b;");
    const r = resolveAnchor(GOOD, { line: "return a + b;", hash });

    assert.equal(r.ok, true);

    if (!r.ok) {
        return;
    }

    assert.equal(r.index, 1);
    assert.equal(r.hash, hash);
    assert.equal(resolveAnchor(GOOD, { line: "return a + b;" }).ok, true);

    const indented = "function f() {\n  return 1;\n}\n";
    const trimmed = resolveAnchor(indented, {
        line: "return 1;",
        hash: hashLine("  return 1;  "),
    });

    assert.equal(trimmed.ok, true);

    if (trimmed.ok) {
        assert.equal(trimmed.index, 1);
        assert.equal(trimmed.line, "  return 1;");
    }
});

test("missing, duplicate, wrong and malformed hashes fail closed with retry guidance", () => {
    const missing = resolveAnchor(GOOD, { line: "not here" });

    assert.equal(missing.ok, false);

    if (!missing.ok) {
        assert.match(missing.error, /not found/);
        assert.match(missing.error, /Read the file again/);
    }

    const mismatch = resolveAnchor(GOOD, {
        line: "return a + b;",
        hash: "deadbeefcafe",
    });

    assert.equal(mismatch.ok, false);

    if (!mismatch.ok) {
        assert.match(mismatch.error, /hash mismatch/);
        assert.match(mismatch.error, /read the file again/i);
    }

    const malformed = resolveAnchor(GOOD, { line: "return a + b;", hash: "xyz" });

    assert.equal(malformed.ok, false);

    if (!malformed.ok) {
        assert.match(malformed.error, /12 lowercase hex/);
    }

    const duplicateFile = "const x = 1;\nconst x = 1;\n";
    const duplicate = resolveAnchor(duplicateFile, {
        line: "const x = 1;",
        hash: hashLine("const x = 1;"),
    });

    assert.equal(duplicate.ok, false);

    if (!duplicate.ok) {
        assert.match(duplicate.error, /duplicate anchor/);
        assert.match(duplicate.error, /lines 1, 2/);
    }
});

test("unicode, blank lines, BOM and CRLF normalize like exact edit and keep their bytes", () => {
    const raw = '\uFEFFconst name = "café";\r\n\r\nconst done = true;\r\n';
    const unicode = resolveAnchor(raw, {
        line: 'const name = "café";',
        hash: hashLine('const name = "café";'),
    });

    assert.equal(unicode.ok, true);

    if (unicode.ok) {
        assert.equal(unicode.index, 0);
    }

    const blank = resolveAnchor(raw, { line: "", hash: hashLine("") });

    assert.equal(blank.ok, true);

    if (blank.ok) {
        assert.equal(blank.index, 1);
    }

    const result = applyAnchoredEdits(
        raw,
        [
            {
                anchor: { line: "const done = true;", hash: hashLine("const done = true;") },
                replacement: "const done = false;\n\nconst extra = 1;",
            },
            { anchor: { line: "", hash: hashLine("") }, replacement: "// gap" },
        ],
        { path: "sample.ts" },
    );

    assert.equal(result.ok, true);

    if (!result.ok) {
        return;
    }

    assert.equal(
        result.text,
        '\uFEFFconst name = "café";\r\n// gap\r\nconst done = false;\r\n\r\nconst extra = 1;\r\n',
    );
    assert.equal(result.ending, "\r\n");
    assert.equal(result.bom, "\uFEFF");
    assert.deepEqual(
        result.applied.map((each) => each.index),
        [1, 2],
    );
});

test("overlapping edits and multi-line replacements are refused or applied bottom-up", () => {
    const overlap = applyAnchoredEdits(
        GOOD,
        [
            { anchor: { line: "return a + b;" }, replacement: "  return 1;" },
            { anchor: { line: "return a + b;" }, replacement: "  return 2;" },
        ],
        { path: "sample.js" },
    );

    assert.equal(overlap.ok, false);

    if (!overlap.ok) {
        assert.match(overlap.error, /overlapping edits/);
        assert.match(overlap.error, /line 2/);
    }

    const multi = applyAnchoredEdits(
        GOOD,
        [
            {
                anchor: { line: "return a + b;", hash: hashLine("return a + b;") },
                replacement: "  const sum = a + b;\n  return sum;",
            },
            {
                anchor: {
                    line: "export function add(a, b) {",
                    hash: hashLine("export function add(a, b) {"),
                },
                replacement: "export function add(a: number, b: number) {",
            },
        ],
        { path: "sample.ts" },
    );

    assert.equal(multi.ok, true);

    if (!multi.ok) {
        return;
    }

    assert.equal(
        multi.text,
        "export function add(a: number, b: number) {\n  const sum = a + b;\n  return sum;\n}\n",
    );
});

test("the JS/TS syntax gate rejects broken output and accepts regex and template syntax", () => {
    const bad = applyAnchoredEdits(
        "const x = 1;\n",
        [
            {
                anchor: { line: "const x = 1;", hash: hashLine("const x = 1;") },
                replacement: "const x = {",
            },
        ],
        { path: "sample.js" },
    );

    assert.equal(bad.ok, false);

    if (!bad.ok) {
        assert.match(bad.error, /invalid JS\/TS syntax/);
        assert.match(bad.error, /Nothing was written/);
    }

    const valid = applyAnchoredEdits(
        "const x = 1;\n",
        [
            {
                anchor: { line: "const x = 1;", hash: hashLine("const x = 1;") },
                replacement: 'const re = /[(){}"\']/g; const s = `a ${ok ? "{" : "}"} b`;',
            },
        ],
        { path: "sample.ts" },
    );

    assert.equal(valid.ok, true);

    assert.deepEqual(
        checkSyntaxJS('const r = /[(){}\'"]/g;\nconst s = `a ${ok ? "{" : "}"} b`;\n'),
        { ok: true },
    );
    assert.deepEqual(checkSyntaxJS("return !/\\) [ZX] /.test(x);\n"), { ok: true });
    assert.equal(checkSyntaxJS("function f() {\n").ok, false);
    assert.equal(checkSyntaxJS("const s = 'oops\n").ok, false);
    assert.equal(checkSyntaxJS("/* never ends").ok, false);
    assert.equal(checkSyntaxJS("const r = /unterminated\n").ok, false);
    assert.equal(checkSyntaxJS("const s = `unterminated").ok, false);
    assert.equal(checkSyntaxJS("const x = (1];").ok, false);

    const markdown = applyAnchoredEdits(
        "# Notes\n",
        [
            {
                anchor: { line: "# Notes", hash: hashLine("# Notes") },
                replacement: "# Notes { not JS",
            },
        ],
        { path: "notes.md" },
    );

    assert.equal(markdown.ok, true);
});

test("read annotation and hash formatting line numbers and the diff card stay consistent", () => {
    assert.equal(
        annotateAnchoredRead("const a = 1;\r\nconst b = 2;\r\n", 1),
        `1#${hashLine("const a = 1;")}|const a = 1;\n2#${hashLine("const b = 2;")}|const b = 2;\n`,
    );
    assert.equal(annotateAnchoredRead("one\n", 5), `5#${hashLine("one")}|one\n`);

    const base = "one\ntwo\nthree\n";
    const content = "one\nTWO\nTHREE\nthree\n";
    const diff = generateAnchoredDiff("a.ts", base, content, [
        { index: 1, line: "two", replacement: "TWO\nTHREE" },
    ]);

    assert.equal(diff.firstChangedLine, 2);
    assert.match(diff.diff, /^ 1 one$/m);
    assert.match(diff.diff, /^-2 two$/m);
    assert.match(diff.diff, /^\+2 TWO$/m);
    assert.match(diff.diff, /^\+3 THREE$/m);
    assert.match(diff.diff, /^ 3 three$/m);
    assert.match(diff.patch, /^--- a\.ts$/m);
    assert.match(diff.patch, /^\+\+\+ a\.ts$/m);
});

// --- In the running app ------------------------------------------------------------

let app: App;
let steps: FauxResponseStep[] = [];
let stepIndex = 0;

const done: FauxResponseStep = () => fauxAssistantMessage([fauxText("done")]);

const route: FauxResponseStep = (request, options, state, model) => {
    const step = steps[stepIndex++] ?? done;

    return typeof step === "function" ? step(request, options, state, model) : step;
};

const tool = (name: string, args: Parameters<typeof fauxToolCall>[1]) => () =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const textOf = (content: Message["content"]): string =>
    typeof content === "string"
        ? content
        : content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("\n");

const results = async (id: ConversationId) => {
    const view = (await (await app.harness.conversation(id, context))!.context(
        context,
    )) as ContextView;

    return view.messages
        .filter(
            (message): message is Extract<Message, { role: "toolResult" }> =>
                message.role === "toolResult",
        )
        .map((message) => ({
            error: message.isError === true,
            text: textOf(message.content),
        }));
};

const run = async (id: ConversationId, ...calls: FauxResponseStep[]) => {
    const before = (await results(id)).length;

    steps = [...calls, done];
    stepIndex = 0;
    await say(app, id, "go");

    return (await results(id)).slice(before);
};

const toolsOf = async (id: ConversationId) => {
    const agent = await (await app.conversation(id)).agent(context);

    return new Map(agent.tools.map((each) => [each.name, each]));
};

type SchemaShape = {
    properties: Record<string, { items?: { properties?: Record<string, unknown> } }>;
};

const setStyle = (style: "exact" | "anchored" | null) =>
    app.setExtensionSettings(owner(app), "anchored-edit", {
        [EDIT_STYLE_SETTING]: style,
    });

/** Wait for the next approval in a conversation, answer it, and return it. */
async function answerApproval(id: ConversationId, allow: boolean, by: string) {
    for (let tries = 0; tries < 400; tries++) {
        const waiting = app.approvals.forConversation(id)[0];

        if (waiting !== undefined) {
            assert.equal(app.approvals.answer(waiting.id, { allow, by }), true);

            return waiting;
        }

        await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.fail("no approval was asked for");
}

before(async () => {
    mkdirSync(remote, { recursive: true });
    writeFileSync(
        fakeSsh,
        '#!/bin/sh\nfor a; do last=$a; done\ncase " $* " in *" -O "*) exit 0;; esac\ncd "$FAKE_HOST_HOME" && exec sh -c "$last"\n',
    );
    chmodSync(fakeSsh, 0o755);
    process.env.PI_POCKET_SSH = fakeSsh;
    process.env.FAKE_HOST_HOME = remote;
    app = await openApp(scriptedModel(route));
});

afterEach(async () => {
    const module = app.loader.list().find((each) => each.file === "anchored-edit.ts");

    if (module !== undefined && !module.enabled) {
        await app.setExtensionEnabled(owner(app), "anchored-edit.ts", true);
    }

    setStyle(null);
    await app.setHosts(owner(app), []);
});

after(async () => {
    await app?.close();
    delete process.env.PI_POCKET_SSH;
    delete process.env.FAKE_HOST_HOME;
    cleanUp();
});

test("the anchored-edit module defaults to exact and keeps exact edits, read output, and diffs unchanged", async () => {
    const module = app.loader.list().find((each) => each.file === "anchored-edit.ts")!;

    assert.equal(module.enabled, true);
    assert.equal(module.title, "Anchored edits");
    assert.match(module.summary, /^Anchored edits: an optional edit style/);
    assert.equal(
        app.extensionSettings(owner(app), "anchored-edit").values[EDIT_STYLE_SETTING],
        "exact",
    );
    assert.equal(editStyle(undefined), "exact");
    assert.equal(editStyle("anchored"), "anchored");
    assert.equal(editStyle("other"), "exact");

    const id = await newSession(app);
    const file = join(work, "anchored-exact.txt");

    writeFileSync(file, "one\ntwo\n");

    const tools = await toolsOf(id);
    const edit = tools.get("edit")!;
    const read = tools.get("read")!;
    const editSchema = edit.parameters as SchemaShape;

    assert.match(edit.description, /exact text replacement/);
    assert.deepEqual(Object.keys(editSchema.properties.edits!.items!.properties!), [
        "oldText",
        "newText",
    ]);
    assert.ok(!read.description.includes(ANCHORED_READ_NOTE));

    const [readResult, editResult] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", { path: file, edits: [{ oldText: "two", newText: "three" }] }),
    );

    assert.equal(readResult!.error, false);
    assert.equal(readResult!.text, "one\ntwo\n");
    assert.equal(editResult!.error, false, editResult!.text);
    assert.match(editResult!.text, /Successfully replaced 1 block\(s\)/);
    assert.equal(readFileSync(file, "utf8"), "one\nthree\n");

    const toolResult = (await app.transcripts.allEntries(id, true)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "edit",
    );

    assert.equal(toolResult?.kind, "toolResult");

    if (toolResult?.kind === "toolResult") {
        const details = toolResult.details as { diff?: string; firstChangedLine?: number };

        assert.match(details.diff ?? "", /^-2 two$/m);
        assert.match(details.diff ?? "", /^\+2 three$/m);
        assert.equal(details.firstChangedLine, 2);
    }
});

test("switching the setting to anchored changes the next read and edit without a restart", async () => {
    const id = await newSession(app);
    const file = join(work, "anchored-switch.txt");

    writeFileSync(file, "alpha\nbeta\n");

    const exactTools = await toolsOf(id);

    assert.deepEqual(
        Object.keys(
            (exactTools.get("edit")!.parameters as SchemaShape).properties.edits!.items!
                .properties!,
        ),
        ["oldText", "newText"],
    );

    setStyle("anchored");

    const anchoredTools = await toolsOf(id);
    const edit = anchoredTools.get("edit")!;
    const read = anchoredTools.get("read")!;

    assert.equal(edit.description, ANCHORED_EDIT_DESCRIPTION);
    assert.deepEqual(
        Object.keys((edit.parameters as SchemaShape).properties.edits!.items!.properties!),
        ["line", "hash", "replacement"],
    );
    assert.ok(read.description.endsWith(ANCHORED_READ_NOTE));

    const [readResult, editResult] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "beta",
                    hash: hashLine("beta"),
                    replacement: "beta\nbeta two",
                },
            ],
        }),
    );

    assert.equal(readResult!.error, false);
    assert.equal(readResult!.text, `1#${hashLine("alpha")}|alpha\n2#${hashLine("beta")}|beta\n`);
    assert.equal(editResult!.error, false, editResult!.text);
    assert.match(editResult!.text, /Successfully replaced 1 block\(s\)/);
    assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\nbeta two\n");

    // Without a restart, back to exact: read is plain and exact edit works again.
    setStyle("exact");

    const [plain, exactAgain] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", { path: file, edits: [{ oldText: "beta two", newText: "beta three" }] }),
    );

    assert.equal(plain!.text, "alpha\nbeta\nbeta two\n");
    assert.equal(exactAgain!.error, false, exactAgain!.text);
    assert.equal(readFileSync(file, "utf8"), "alpha\nbeta\nbeta three\n");
});

test("anchored read and edit match hashes over BOM and CRLF and keep the bytes", async () => {
    setStyle("anchored");

    const id = await newSession(app);
    const file = join(work, "anchored-crlf.ts");

    writeFileSync(file, "\uFEFFconst a = 1;\r\nconst b = 2;\r\n", "utf8");

    const [readResult, editResult, again] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "const b = 2;",
                    hash: hashLine("const b = 2;"),
                    replacement: "const b = 3;\nconst c = 4;",
                },
            ],
        }),
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "const a = 1;",
                    hash: hashLine("const a = 1;"),
                    replacement: "const a = 10;",
                },
            ],
        }),
    );

    assert.equal(readResult!.error, false);
    assert.equal(
        readResult!.text,
        `1#${hashLine("const a = 1;")}|const a = 1;\n2#${hashLine("const b = 2;")}|const b = 2;\n`,
    );
    assert.equal(editResult!.error, false, editResult!.text);
    // The read-first stamp followed the edit: a second anchored edit needs no re-read.
    assert.equal(again!.error, false, again!.text);
    assert.equal(
        readFileSync(file, "utf8"),
        "\uFEFFconst a = 10;\r\nconst b = 3;\r\nconst c = 4;\r\n",
    );

    const editEntry = (await app.transcripts.allEntries(id, true)).find(
        (entry) => entry.kind === "toolResult" && entry.name === "edit",
    );

    assert.equal(editEntry?.kind, "toolResult");

    if (editEntry?.kind === "toolResult") {
        const details = editEntry.details as {
            diff?: string;
            patch?: string;
            firstChangedLine?: number;
        };

        assert.match(details.diff ?? "", /^-2 const b = 2;$/m);
        assert.match(details.diff ?? "", /^\+2 const b = 3;$/m);
        assert.match(details.diff ?? "", /^\+3 const c = 4;$/m);
        assert.equal(details.firstChangedLine, 2);
    }

    // An offset read numbers the annotated lines from the offset.
    setStyle("anchored");

    const offset = await run(id, tool("read", { path: file, offset: 2, limit: 1 }));
    const last = offset.at(-1)!;

    assert.ok(last.text.startsWith(`2#${hashLine("const b = 3;")}|const b = 3;\n`), last.text);
});

test("anchored edits fail closed on wrong hash, missing line, changed file, and invalid schema or hash", async () => {
    setStyle("anchored");

    const id = await newSession(app);
    const file = join(work, "anchored-fail.ts");
    const original = "const a = 1;\nconst b = 2;\n";

    writeFileSync(file, original);

    // Read first: one valid edit plus one wrong hash is atomic, nothing is written.
    const [, wrongHash] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "const b = 2;",
                    hash: hashLine("const b = 2;"),
                    replacement: "const b = 20;",
                },
                {
                    line: "const a = 1;",
                    hash: "deadbeefcafe",
                    replacement: "const a = 10;",
                },
            ],
        }),
    );

    assert.equal(wrongHash!.error, true);
    assert.match(wrongHash!.text, /hash mismatch/);
    assert.match(wrongHash!.text, /read the file again/i);
    assert.equal(readFileSync(file, "utf8"), original);

    // Missing anchor fails closed too.
    const [missing] = await run(
        id,
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "const gone = 3;",
                    hash: hashLine("const gone = 3;"),
                    replacement: "const gone = 4;",
                },
            ],
        }),
    );

    assert.equal(missing!.error, true);
    assert.match(missing!.text, /not found/);
    assert.equal(readFileSync(file, "utf8"), original);

    // Malformed hash and schema errors write nothing.
    const [malformed] = await run(
        id,
        tool("edit", {
            path: file,
            edits: [{ line: "const a = 1;", hash: "xyz", replacement: "const a = 10;" }],
        }),
    );

    assert.equal(malformed!.error, true);
    assert.match(malformed!.text, /12 lowercase hex/);
    assert.equal(readFileSync(file, "utf8"), original);

    const [schemaError] = await run(
        id,
        tool("edit", {
            path: file,
            edits: [{ oldText: "const a = 1;", newText: "const a = 10;" }],
        }),
    );

    assert.equal(schemaError!.error, true);
    assert.equal(readFileSync(file, "utf8"), original);

    // A changed file is refused by read-first before the anchored edit runs.
    writeFileSync(file, "const a = 1;\nconst b = 99;\n");

    const [stale] = await run(
        id,
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "const a = 1;",
                    hash: hashLine("const a = 1;"),
                    replacement: "const a = 10;",
                },
            ],
        }),
    );

    assert.equal(stale!.error, true);
    assert.match(stale!.text, /changed since you last read it/);
    assert.equal(readFileSync(file, "utf8"), "const a = 1;\nconst b = 99;\n");
});

test("turning the module off restores exact editing even when anchored was selected", async () => {
    setStyle("anchored");

    const id = await newSession(app);
    const file = join(work, "anchored-off.txt");

    writeFileSync(file, "plain\n");

    await app.setExtensionEnabled(owner(app), "anchored-edit.ts", false);

    const tools = await toolsOf(id);
    const edit = tools.get("edit")!;

    assert.match(edit.description, /exact text replacement/);
    assert.ok(!tools.get("read")!.description.includes(ANCHORED_READ_NOTE));

    const [readResult, editResult] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", { path: file, edits: [{ oldText: "plain", newText: "changed" }] }),
    );

    assert.equal(readResult!.text, "plain\n");
    assert.equal(editResult!.error, false, editResult!.text);
    assert.equal(readFileSync(file, "utf8"), "changed\n");

    await app.setExtensionEnabled(owner(app), "anchored-edit.ts", true);
    setStyle(null);
});

test("anchored JS/TS syntax gate writes nothing and a valid edit accepts repaired args", async () => {
    setStyle("anchored");

    const id = await newSession(app);
    const file = join(work, "anchored-syntax.ts");
    const original = "export const value = 1;\n";
    const hash = hashLine("export const value = 1;");

    writeFileSync(file, original);

    // Read-first still refuses an anchored edit on a file this session has not read.
    const [unread] = await run(
        id,
        tool("edit", {
            path: file,
            edits: [
                { line: "export const value = 1;", hash, replacement: "export const value = 2;" },
            ],
        }),
    );

    assert.equal(unread!.error, true);
    assert.match(unread!.text, /have not read it/);
    assert.equal(readFileSync(file, "utf8"), original);

    const [readResult, broken] = await run(
        id,
        tool("read", { path: file }),
        tool("edit", {
            path: file,
            edits: [
                {
                    line: "export const value = 1;",
                    hash,
                    replacement: "export const value = {",
                },
            ],
        }),
    );

    assert.equal(readResult!.error, false);
    assert.equal(broken!.error, true);
    assert.match(broken!.text, /invalid JS\/TS syntax/);
    assert.match(broken!.text, /Nothing was written/);
    assert.equal(readFileSync(file, "utf8"), original);

    // A single edit sent as a JSON string is repaired before validation, then applied in one write.
    const [fixed] = await run(
        id,
        tool("edit", {
            path: file,
            edits: JSON.stringify({
                line: "export const value = 1;",
                hash,
                replacement: "export const value = 2;\nexport const other = 3;",
            }),
        } as never),
    );

    assert.equal(fixed!.error, false, fixed!.text);
    assert.equal(readFileSync(file, "utf8"), "export const value = 2;\nexport const other = 3;\n");
});

test("anchored edits work on an SSH host, keep read-first and Hosts approvals", async () => {
    setStyle("anchored");
    await app.setHosts(owner(app), [gpu]);

    const id = await newSession(app);
    const file = join(remote, "anchored-host.ts");

    writeFileSync(file, "const x = 1;\n");

    // Read-first guards host files: an unread remote file is refused.
    const [refused] = await run(
        id,
        tool("edit", {
            path: "anchored-host.ts",
            host: "gpu",
            edits: [
                {
                    line: "const x = 1;",
                    hash: hashLine("const x = 1;"),
                    replacement: "const x = 2;",
                },
            ],
        }),
    );

    assert.equal(refused!.error, true);
    assert.match(refused!.text, /have not read it/);
    assert.equal(readFileSync(file, "utf8"), "const x = 1;\n");

    const [readResult, editResult] = await run(
        id,
        tool("read", { path: "anchored-host.ts", host: "gpu" }),
        tool("edit", {
            path: "anchored-host.ts",
            host: "gpu",
            edits: [
                {
                    line: "const x = 1;",
                    hash: hashLine("const x = 1;"),
                    replacement: "const x = 2;",
                },
            ],
        }),
    );

    assert.equal(readResult!.error, false);
    assert.equal(readResult!.text, `1#${hashLine("const x = 1;")}|const x = 1;\n`);
    assert.equal(editResult!.error, false, editResult!.text);
    assert.equal(readFileSync(file, "utf8"), "const x = 2;\n");

    // Ask mode still asks before the anchored edit on the host.
    await app.setHosts(owner(app), [{ ...gpu, mode: "ask" }]);

    const pending = run(
        id,
        tool("edit", {
            path: "anchored-host.ts",
            host: "gpu",
            edits: [
                {
                    line: "const x = 2;",
                    hash: hashLine("const x = 2;"),
                    replacement: "const x = 3;",
                },
            ],
        }),
    );
    const asked = await answerApproval(id, true, "Owner");

    assert.match(asked.tool, /^edit on gpu$/);
    assert.equal((await pending).at(-1)!.error, false);
    assert.equal(readFileSync(file, "utf8"), "const x = 3;\n");
});

test("anchored edit still goes through Lancet Guard approvals and a denial writes nothing", async () => {
    setStyle("anchored");

    const guardModule = app.loader.list().find((each) => each.file === "guard.ts")!;

    await app.setExtensionEnabled(owner(app), "guard.ts", true);

    const judge = app.guard.judge;
    const judged: string[] = [];

    app.guard.judge = async (tool, args) => {
        if (tool !== "edit") {
            return undefined;
        }

        judged.push(String(args.path));

        return {
            subject: `edit ${String(args.path)}`,
            decision: {
                action: "ask",
                reason: "risky edit",
                source: "rules",
                terminate: false,
            },
        } as never;
    };

    try {
        const id = await newSession(app);
        const file = join(work, "anchored-guard.ts");

        writeFileSync(file, "const g = 1;\n");

        const deniedRun = run(
            id,
            tool("read", { path: file }),
            tool("edit", {
                path: file,
                edits: [
                    {
                        line: "const g = 1;",
                        hash: hashLine("const g = 1;"),
                        replacement: "const g = 2;",
                    },
                ],
            }),
        );
        const denied = await answerApproval(id, false, "Guardian");

        assert.match(denied.tool, /^edit$/);
        const deniedResults = await deniedRun;
        const denial = deniedResults.at(-1)!;

        assert.equal(denial.error, true);
        assert.match(denial.text, /Guardian denied this edit call after Lancet Guard asked/);
        assert.equal(readFileSync(file, "utf8"), "const g = 1;\n");
        assert.deepEqual(judged, [file]);

        const allowedRun = run(
            id,
            tool("edit", {
                path: file,
                edits: [
                    {
                        line: "const g = 1;",
                        hash: hashLine("const g = 1;"),
                        replacement: "const g = 2;",
                    },
                ],
            }),
        );
        const allowed = await answerApproval(id, true, "Guardian");

        assert.match(allowed.tool, /^edit$/);
        const allowedResults = await allowedRun;

        assert.equal(allowedResults.at(-1)!.error, false, allowedResults.at(-1)!.text);
        assert.equal(readFileSync(file, "utf8"), "const g = 2;\n");
        assert.equal(judged.length, 2);
    } finally {
        app.guard.judge = judge;
        await app.setExtensionEnabled(owner(app), "guard.ts", false);
    }

    assert.equal(guardModule.title, "Lancet Guard");
});
