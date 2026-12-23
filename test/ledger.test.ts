// Run ledger: SQLite schema and idempotence, privacy redaction, queue retries, run/tool integration, metabolism
// proposals and owner approval boundary, weekly metrics, optional local model review gating, CLI JSON, and health.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { DatabaseSync } from "node:sqlite";
import type { ConversationId } from "@earendil-works/pi-durable";
import { MemoryDoc, type Lesson } from "../src/server/docs.ts";
import type { HadalApp } from "../src/server/app.ts";
import { createHandler } from "../src/server/http.ts";
import { Ledger, type LedgerToolCallInput } from "../src/server/ledger/ledger.ts";
import {
    classifyErrorKind,
    classifyTaskKind,
    errorSignature,
    privateSignature,
    redact,
} from "../src/server/ledger/privacy.ts";
import {
    parseModelProposals,
    probeEngineIdle,
    runModelReview,
} from "../src/server/ledger/review.ts";
import { LedgerStore } from "../src/server/ledger/store.ts";
import type { LedgerRunInput, LedgerToolInput } from "../src/server/ledger/types.ts";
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
} from "./helpers.ts";

const BIN = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));
const DAY = 24 * 60 * 60 * 1000;

function runRow(overrides: Partial<LedgerRunInput>): LedgerRunInput {
    const startedAt = overrides.startedAt ?? 1000;

    return {
        runId: `run-${Math.random().toString(36).slice(2)}`,
        sessionId: 1,
        audience: "session",
        model: "faux/faux-1",
        provider: "faux",
        profile: "default",
        taskKind: "chat",
        outcome: "done",
        startedAt,
        endedAt: startedAt + 500,
        durationMs: 500,
        inputTokens: 10,
        outputTokens: 5,
        cacheReadTokens: 2,
        cacheWriteTokens: 1,
        cost: 0.01,
        errorSignature: null,
        errorKind: null,
        approvalNeeded: false,
        approvalDecision: null,
        ...overrides,
    };
}

function toolRow(overrides: Partial<LedgerToolInput>): LedgerToolInput {
    return {
        eventKey: `ev-${Math.random().toString(36).slice(2)}`,
        runId: null,
        sessionId: 1,
        audience: "session",
        tool: "bash",
        outcome: "error",
        errorSignature: "Command exited with code 1",
        errorKind: "command_failed",
        repaired: false,
        retryOf: null,
        fixFor: null,
        approvalId: null,
        approvalNeeded: false,
        approvalDecision: null,
        createdAt: 1000,
        ...overrides,
    };
}

// ─── Pure privacy and classification ───────────────────────────────────────

test("error signatures redact secrets, normalise ids and paths, and classify kinds", () => {
    const secret =
        "Provider error: Authorization: Bearer sk-secret-1234567890 token=abc123456789 password: hunter2";
    const sig = errorSignature(secret);

    assert.ok(!sig.signature.includes("sk-secret"));
    assert.ok(!sig.signature.includes("abc123456789"));
    assert.ok(!sig.signature.includes("hunter2"));
    assert.match(sig.signature, /\[redacted\]/);
    assert.equal(sig.kind, "model_error");

    const first = errorSignature("ENOENT: no such file /home/alice/project/a.txt line 12");
    const second = errorSignature("ENOENT: no such file /home/bob/other/b.txt line 99");

    assert.equal(first.signature, second.signature);
    assert.equal(first.kind, "not_found");
    assert.ok(!redact("see https://user:pass@example.com/a?token=1#x").includes("pass"));
    assert.equal(classifyErrorKind("", "invalid_arguments"), "invalid_arguments");
    assert.equal(classifyErrorKind("Command timed out after 5 seconds"), "timeout");
    assert.equal(classifyErrorKind("429 too many requests"), "rate_limit");
    assert.equal(classifyTaskKind(["read", "grep"]), "inspect");
    assert.equal(classifyTaskKind(["read", "edit"]), "edit");
    assert.equal(classifyTaskKind(["bash"]), "shell");
    assert.equal(classifyTaskKind(["subagent"]), "orchestrate");
    assert.equal(classifyTaskKind([]), "chat");
    assert.match(privateSignature("secret text"), /^private:[0-9a-f]{24}$/);
});

// ─── Store schema, migration, idempotence ──────────────────────────────────

test("the SQLite schema migrates, reopens with rows, and applies duplicate rows once", () => {
    const dir = join(root, "ledger-schema");
    const file = join(dir, "ledger.sqlite");
    let store = new LedgerStore(file);

    assert.equal(store.schemaVersion(), 1);

    const run = runRow({ runId: "same-run", startedAt: 100, endedAt: 600 });
    const tool = toolRow({ eventKey: "same-call", createdAt: 120 });

    assert.equal(
        store.applyBatch([
            { type: "run", row: run },
            { type: "tool", row: tool },
        ]),
        2,
    );
    assert.equal(
        store.applyBatch([
            { type: "run", row: run },
            { type: "tool", row: tool },
        ]),
        2,
    );
    assert.equal(store.counts().runs, 1);
    assert.equal(store.counts().toolEvents, 1);

    const first = store.upsertProposal({
        id: "p-one",
        fingerprint: "lesson:bash:exit",
        kind: "memory_lesson",
        target: null,
        title: "Repeated bash failure",
        body: "Check the command before retrying.",
        evidence: { count: 2 },
        now: 1000,
    });

    assert.equal(first.created, true);
    assert.equal(first.proposal.status, "proposed");

    const again = store.upsertProposal({
        id: "p-different-id",
        fingerprint: "lesson:bash:exit",
        kind: "memory_lesson",
        target: null,
        title: "Repeated bash failure",
        body: "Check the command before retrying.",
        evidence: { count: 2 },
        now: 2000,
    });

    assert.equal(again.created, false);
    assert.equal(again.updated, false);
    assert.equal(again.proposal.id, "p-one");

    const updated = store.upsertProposal({
        id: "p-other",
        fingerprint: "lesson:bash:exit",
        kind: "memory_lesson",
        target: null,
        title: "Repeated bash failure",
        body: "Check the command and its arguments before retrying.",
        evidence: { count: 3 },
        now: 3000,
    });

    assert.equal(updated.updated, true);
    assert.equal(updated.proposal.id, "p-one");
    assert.equal(updated.proposal.body, "Check the command and its arguments before retrying.");

    store.close();
    store = new LedgerStore(file);
    assert.equal(store.schemaVersion(), 1);
    assert.equal(store.counts().runs, 1);
    assert.equal(store.proposals().length, 1);
    store.close();

    // A newer schema is refused instead of written by older code.
    const db = new DatabaseSync(file);

    db.exec("PRAGMA user_version = 99");
    db.close();
    assert.throws(() => new LedgerStore(file), /schema version 99/);

    // Resetting to zero runs the idempotent migration and keeps existing rows.
    const db2 = new DatabaseSync(file);

    db2.exec("PRAGMA user_version = 0");
    db2.close();

    store = new LedgerStore(file);
    assert.equal(store.schemaVersion(), 1);
    assert.equal(store.counts().runs, 1);
    store.close();
});

test("retention and row caps bound stored rows", () => {
    const file = join(root, "ledger-bounds", "ledger.sqlite");
    const store = new LedgerStore(file, {
        bounds: {
            retentionDays: 10,
            maxRuns: 3,
            maxToolEvents: 2,
            maxRecalls: 2,
            maxBytes: 1024 * 1024,
        },
    });
    const now = 30 * DAY;
    const events = [
        ...Array.from({ length: 5 }, (_, index) => ({
            type: "run" as const,
            row: runRow({
                runId: `r-${String(index)}`,
                startedAt: now - index * DAY,
                endedAt: now - index * DAY,
            }),
        })),
        {
            type: "run" as const,
            row: runRow({ runId: "old", startedAt: 1, endedAt: 2 }),
        },
        ...Array.from({ length: 4 }, (_, index) => ({
            type: "tool" as const,
            row: toolRow({ eventKey: `t-${String(index)}`, createdAt: now - index * 1000 }),
        })),
        ...Array.from({ length: 4 }, (_, index) => ({
            type: "tool" as const,
            row: toolRow({ eventKey: `old-t-${String(index)}`, createdAt: 1 }),
        })),
        ...Array.from({ length: 3 }, (_, index) => ({
            type: "recall" as const,
            row: {
                eventKey: `rc-${String(index)}`,
                sessionId: 1,
                audience: "session" as const,
                signature: "s",
                tool: "bash",
                hit: true,
                source: "hint" as const,
                createdAt: now - index,
            },
        })),
    ];

    store.applyBatch(events);
    const result = store.prune(now);

    assert.ok(result.deleted > 0);
    assert.equal(store.counts().runs, 3);
    assert.equal(store.counts().toolEvents, 2);
    assert.equal(store.counts().recalls, 2);
    store.close();
});

// ─── Privacy boundary ──────────────────────────────────────────────────────

test("private conversations keep hashed signatures and no prompt, output, or secret text", async () => {
    const dir = join(root, "ledger-private");
    const file = join(dir, "ledger.sqlite");
    const secret = "sk-supersecret-9876543210";
    const promptText = "PRIVATE PROMPT TEXT SHOULD NEVER BE STORED";
    const now = 10_000;
    let privateMode = true;
    const app = {
        dataDir: dir,
        now: () => now,
        log: () => {},
        rootOf: (id: number) => id,
        sessionMeta: () => (privateMode ? { pip: "owner" } : { cwd: dir }),
        pip: { ownerOf: () => (privateMode ? "owner" : undefined) },
        profileFor: () => ({ name: "default" }),
        config: { userById: () => ({ role: "owner" }) },
    } as unknown as HadalApp;
    const ledger = new Ledger({ app, file, flushDelayMs: 100_000 });

    ledger.runStarted(7, "private-run", { provider: "faux", modelId: "faux-1" });
    ledger.recordToolCall({
        conversationId: 7,
        taskId: "task-1",
        callId: "call-1",
        tool: "bash",
        isError: true,
        diagnostics: [
            { severity: "error", code: "exit_code", message: "Command exited with code 1" },
        ],
        outputText: `fatal: ${promptText} token=${secret} /home/alice/private/file`,
    });
    ledger.runEnded(7, "failed", `provider error password=${secret} ${promptText}`);
    await ledger.flush();

    const errors = ledger.errors();
    const summary = ledger.summary();

    assert.equal(errors.errors.length, 2);

    for (const group of errors.errors) {
        assert.match(group.signature, /^private:[0-9a-f]{24}$/);
        assert.ok(!group.signature.includes(secret));
    }

    assert.equal(summary.rows.runs, 1);
    assert.equal(ledger.health().rows.toolEvents, 1);

    await ledger.close();

    const bytes = [file, file + "-wal"]
        .filter((path) => existsSync(path))
        .map((path) => readFileSync(path).toString("utf8"))
        .join("\n");

    assert.ok(!bytes.includes(secret), "the secret never reaches the ledger file");
    assert.ok(!bytes.includes(promptText), "prompt text never reaches the ledger file");
    assert.ok(!bytes.includes("/home/alice/private"), "private paths are hashed away");

    // A public session keeps the redacted signature and the session id, still without secrets.
    privateMode = false;
    const publicFile = join(root, "ledger-public", "ledger.sqlite");
    const publicLedger = new Ledger({ app, file: publicFile, flushDelayMs: 100_000 });

    publicLedger.runStarted(8, "public-run", { provider: "faux", modelId: "faux-1" });
    publicLedger.recordToolCall({
        conversationId: 8,
        taskId: "task-2",
        callId: "call-2",
        tool: "bash",
        isError: true,
        diagnostics: [
            { severity: "error", code: "exit_code", message: "Command exited with code 2" },
        ],
        outputText: `fatal: token=${secret}`,
    });
    publicLedger.runEnded(8, "failed", `API error with ${secret}`);
    await publicLedger.flush();

    const publicErrors = publicLedger.errors();
    const publicBytes = [publicFile, publicFile + "-wal"]
        .filter((path) => existsSync(path))
        .map((path) => readFileSync(path).toString("utf8"))
        .join("\n");

    assert.ok(publicErrors.errors.some((group) => group.signature.includes("[redacted]")));
    assert.ok(!publicBytes.includes(secret));
    assert.equal(publicLedger.summary().rows.runs, 1);
    await publicLedger.close();
});

// ─── Queue: concurrency, retry, and non-fatal failures ─────────────────────

test("two ledgers write concurrently to one ledger file without losing rows", async () => {
    const file = join(root, "ledger-concurrent", "ledger.sqlite");
    const a = new Ledger({ file, flushDelayMs: 100_000, log: () => {} });
    const b = new Ledger({ file, flushDelayMs: 100_000, log: () => {} });

    for (let index = 0; index < 10; index++) {
        a.runStarted(1, `a-${String(index)}`, { provider: "faux", modelId: "faux-1" });
        a.runEnded(1, "done");
        b.runStarted(2, `b-${String(index)}`, { provider: "faux", modelId: "faux-1" });
        b.runEnded(2, "done");
    }

    const flushed = await Promise.all([a.flush(), b.flush()]);

    assert.equal(flushed[0].written, 10);
    assert.equal(flushed[1].written, 10);
    assert.equal(a.health().rows.runs, 20);
    assert.equal(b.health().rows.runs, 20);
    await a.close();
    await b.close();
});

test("ledger failures are counted, retried, and never thrown into the caller", async () => {
    const bad = join(root, "ledger-retry", "ledger.sqlite");

    mkdirSync(bad, { recursive: true });

    const ledger = new Ledger({
        file: bad,
        flushDelayMs: 100_000,
        maxFlushAttempts: 3,
        log: () => {},
    });

    ledger.runStarted(1, "retry-run", { provider: "faux", modelId: "faux-1" });
    ledger.runEnded(1, "done");
    let result = await ledger.flush();

    assert.equal(result.failed, 1);
    assert.equal(result.written, 0);
    assert.ok(result.remaining > 0);
    assert.equal(ledger.health().open, false);
    assert.match(ledger.health().notes.join(" "), /not open|unavailable/i);

    // The path becomes usable: the queued rows flush on the next attempt.
    rmdirSync(bad);
    result = await ledger.flush();

    assert.equal(result.remaining, 0);
    assert.equal(result.failed, 1);
    assert.equal(ledger.health().rows.runs, 1);
    assert.equal(ledger.summary().runs.total, 1);
    await ledger.close();

    // A ledger that can never open drops after bounded attempts and stays non-fatal.
    const never = new Ledger({
        file: join(root, "ledger-never", "dir"),
        flushDelayMs: 100_000,
        maxFlushAttempts: 2,
        log: () => {},
    });

    mkdirSync(never.file, { recursive: true });
    never.runStarted(2, "lost-run");
    never.runEnded(2, "done");

    for (let attempt = 0; attempt < 2; attempt++) {
        await never.flush();
    }

    const health = never.health();

    assert.equal(health.open, false);
    assert.ok(health.failedWrites >= 2);
    assert.ok(health.droppedWrites >= 1);
    assert.equal(health.queue.pending, 0);
    assert.equal(health.ok, false);
    await never.close();
});

// ─── Summaries, error signatures, fixes, recalls ───────────────────────────

test("summary and errors report outcomes, task kinds, retries, fixes, repairs, and recalls", async () => {
    const file = join(root, "ledger-summary", "ledger.sqlite");
    let now = 1_000_000;
    const ledger = new Ledger({ file, now: () => now, flushDelayMs: 100_000, log: () => {} });

    ledger.runStarted(1, "run-1", { provider: "faux", modelId: "faux-1" });
    const first = ledger.recordToolCall({
        conversationId: 1,
        taskId: "task-1",
        callId: "call-1",
        tool: "bash",
        isError: true,
        diagnostics: [
            { severity: "error", code: "exit_code", message: "Command exited with code 1" },
        ],
        outputText: "fatal: not a git repository: /tmp/repo-a",
    });

    assert.equal(first.recorded, true);
    assert.equal(first.kind, "command_failed");

    now += 1000;
    const retry = ledger.recordToolCall({
        conversationId: 1,
        taskId: "task-1",
        callId: "call-2",
        tool: "bash",
        isError: true,
        diagnostics: [
            { severity: "error", code: "exit_code", message: "Command exited with code 1" },
        ],
        outputText: "fatal: not a git repository: /tmp/repo-b",
    });

    assert.equal(retry.recorded, true);

    now += 1000;
    const fixed = ledger.recordToolCall({
        conversationId: 1,
        taskId: "task-1",
        callId: "call-3",
        tool: "bash",
        isError: false,
    });

    assert.equal(fixed.recorded, true, "a success after a failure records the fix link");

    now += 1000;
    const later = ledger.recordToolCall({
        conversationId: 1,
        taskId: "task-1",
        callId: "call-4",
        tool: "bash",
        isError: true,
        diagnostics: [
            { severity: "error", code: "exit_code", message: "Command exited with code 1" },
        ],
        outputText: "fatal: not a git repository: /tmp/repo-c",
    });

    assert.equal(later.signature, first.signature);
    ledger.runEnded(1, "done");
    ledger.recordRepair({
        conversationId: 1,
        taskId: "task-1",
        callId: "call-5",
        tool: "edit",
    });

    now += 1000;
    ledger.runStarted(2, "run-2", { provider: "faux", modelId: "faux-2" });
    ledger.runEnded(2, "failed", "provider error: invalid request");
    await ledger.flush();

    const summary = ledger.summary({ now, since: now - DAY });

    assert.equal(summary.rows.runs, 2);
    assert.equal(summary.runs.done, 1);
    assert.equal(summary.runs.failed, 1);
    assert.equal(summary.runs.successRate, 0.5);
    assert.equal(summary.errors.failedRuns, 1);
    assert.equal(summary.errors.toolErrors, 3);
    assert.equal(summary.errors.repeatedErrors, 2);
    assert.equal(summary.errors.repeatErrorRate, 2 / 3);
    assert.equal(summary.byTaskKind.find((row) => row.taskKind === "shell")?.runs, 1);
    assert.equal(summary.byModel.find((row) => row.model === "faux/faux-2")?.failed, 1);

    const errors = ledger.errors({ since: now - DAY }).errors;
    const toolGroup = errors.find((group) => group.source === "tool")!;

    assert.equal(toolGroup.tool, "bash");
    assert.equal(toolGroup.count, 3);
    assert.equal(toolGroup.fixes, 1);
    assert.equal(toolGroup.retries, 1);
    assert.match(toolGroup.hint, /retry succeeded/);

    const runGroup = errors.find((group) => group.source === "run")!;

    assert.equal(runGroup.model, "faux/faux-2");
    assert.equal(runGroup.profile, "default");
    assert.equal(runGroup.count, 1);

    const hint = ledger.recallHint({
        tool: "bash",
        signature: first.signature!,
        conversationId: 1,
        source: "hint",
    });

    assert.match(hint ?? "", /failed this way before/);
    assert.equal(
        ledger.recallHint({ tool: "bash", signature: "never-seen", source: "query" }),
        undefined,
    );
    await ledger.flush();
    assert.equal(ledger.summary({ now }).recalls.total, 2);
    assert.equal(ledger.summary({ now }).recalls.hits, 1);
    await ledger.close();
});

// ─── Weekly metrics and approved change before/after ───────────────────────

test("weekly metrics compare current and previous windows and before/after each approved change", () => {
    const file = join(root, "ledger-weekly", "ledger.sqlite");
    const store = new LedgerStore(file);
    const now = 100 * DAY;
    const previous = now - 9 * DAY;
    const current = now - 2 * DAY;
    const changeAt = now - 4 * DAY;

    store.applyBatch([
        // Previous window: one done, one failed; two identical tool errors (repeat rate 0.5).
        {
            type: "run",
            row: runRow({ runId: "prev-done", startedAt: previous, endedAt: previous }),
        },
        {
            type: "run",
            row: runRow({
                runId: "prev-fail",
                outcome: "failed",
                errorSignature: "boom",
                errorKind: "unknown",
                startedAt: previous + 1000,
                endedAt: previous + 1000,
            }),
        },
        {
            type: "tool",
            row: toolRow({ eventKey: "prev-e1", createdAt: previous + 100 }),
        },
        {
            type: "tool",
            row: toolRow({ eventKey: "prev-e2", createdAt: previous + 200 }),
        },
        // Current window: two done runs, two different errors (repeat rate 0), one recall hit.
        { type: "run", row: runRow({ runId: "cur-done-1", startedAt: current, endedAt: current }) },
        {
            type: "run",
            row: runRow({
                runId: "cur-done-2",
                startedAt: current + 500,
                endedAt: current + 500,
            }),
        },
        {
            type: "tool",
            row: toolRow({
                eventKey: "cur-e1",
                createdAt: current + 100,
                errorSignature: "first",
            }),
        },
        {
            type: "tool",
            row: toolRow({
                eventKey: "cur-e2",
                createdAt: current + 200,
                errorSignature: "second",
            }),
        },
        {
            type: "recall",
            row: {
                eventKey: "cur-r1",
                sessionId: 1,
                audience: "session",
                signature: "first",
                tool: "bash",
                hit: true,
                source: "hint",
                createdAt: current + 300,
            },
        },
    ]);

    store.upsertProposal({
        id: "p-weekly",
        fingerprint: "lesson:weekly",
        kind: "memory_lesson",
        target: null,
        title: "Weekly change",
        body: "A lesson approved during the current window.",
        evidence: { count: 2 },
        now: changeAt,
    });
    store.approveProposal("p-weekly", "owner", changeAt, { lessonId: "abc" });

    const report = store.weekly(now, 7);

    assert.equal(report.current.runs.total, 2);
    assert.equal(report.current.runs.successRate, 1);
    assert.equal(report.current.errors.repeatErrorRate, 0);
    assert.equal(report.current.recalls.hits, 1);
    assert.equal(report.previous.runs.total, 2);
    assert.equal(report.previous.runs.successRate, 0.5);
    assert.equal(report.previous.errors.repeatErrorRate, 0.5);
    assert.equal(report.delta.successRate, 0.5);
    assert.equal(report.delta.repeatErrorRate, -0.5);
    assert.equal(report.delta.recallHits, 1);
    assert.equal(report.changes.length, 1);

    const change = report.changes[0]!;

    assert.equal(change.proposalId, "p-weekly");
    assert.equal(change.before?.runs.total, 2);
    assert.equal(change.after?.runs.total, 2);
    assert.equal(change.delta?.successRate, 0.5);
    assert.equal(change.delta?.repeatErrorRate, -0.5);
    assert.equal(change.delta?.recallHits, 1);
    assert.equal(store.changes().length, 1);
    store.close();
});

// ─── Optional model review gating and parsing ──────────────────────────────

test("model-assisted review skips when busy and stores only pending, sanitized proposals when idle", async () => {
    const store = new LedgerStore(join(root, "ledger-model-review", "ledger.sqlite"));
    const now = 5 * DAY;

    store.applyBatch([
        {
            type: "tool",
            row: toolRow({
                eventKey: "mr-e1",
                createdAt: now - 1000,
                errorSignature: "Command exited with code 1",
            }),
        },
        {
            type: "tool",
            row: toolRow({
                eventKey: "mr-e2",
                createdAt: now - 500,
                errorSignature: "Command exited with code 1",
            }),
        },
    ]);

    let generated = 0;
    const busy = await runModelReview(store, {
        now,
        model: "fake/local",
        checkIdle: async () => ({ idle: false, reason: "local engine is busy" }),
        generate: async () => {
            generated++;

            return "[]";
        },
    });

    assert.equal(busy.skipped, "local engine is busy");
    assert.equal(generated, 0);
    assert.equal(store.proposals().length, 0);

    const raw = JSON.stringify([
        {
            kind: "memory_lesson",
            target: null,
            title: "Repeated command failure",
            body: "Commands fail with exit code 1. Check the command and token=secret123.",
        },
        {
            kind: "profile_note",
            target: "default",
            title: "Profile note",
            body: "Review settings.",
        },
        { kind: "bad_kind", title: "Ignore", body: "Nope" },
        { kind: "skill_note", target: "shell", title: "", body: "Empty title rejected" },
    ]);
    const idle = await runModelReview(store, {
        now,
        model: "fake/local",
        checkIdle: async () => ({ idle: true }),
        generate: async () => raw,
    });

    assert.ok(!("skipped" in idle));
    assert.equal(idle.created, 2);
    assert.ok((idle as { rejected: number }).rejected >= 2);
    assert.equal(store.proposals("proposed").length, 2);
    assert.equal(store.proposals("approved").length, 0);

    for (const proposal of store.proposals()) {
        assert.equal(proposal.status, "proposed");
        assert.ok(!proposal.body.includes("secret123"));
        assert.equal(proposal.evidence.source, "model");
    }

    const parsed = parseModelProposals("not json", store, { now, model: "fake/local" });

    assert.equal(parsed.created, 0);
    assert.equal(parsed.proposals.length, 0);

    store.close();
});

test("engine idle probing treats /running as available only when it answers with an empty list", async () => {
    const json = (body: unknown, status = 200) =>
        (async () =>
            new Response(JSON.stringify(body), {
                status,
                headers: { "content-type": "application/json" },
            })) as unknown as typeof fetch;
    const idle = await probeEngineIdle("http://127.0.0.1:9090/v1", json([]));

    assert.deepEqual(idle, { available: true, idle: true });

    const busy = await probeEngineIdle("http://127.0.0.1:9090/v1", json(["model-a"]));

    assert.equal(busy.available, true);
    assert.equal(busy.idle, false);

    const unavailable = await probeEngineIdle("http://127.0.0.1:9099/v1", json({}, 404));

    assert.equal(unavailable.available, false);
    assert.equal(unavailable.idle, false);
    assert.match(unavailable.reason ?? "", /unavailable/);

    const failed = await probeEngineIdle("http://127.0.0.1:9099/v1", (async () => {
        throw new Error("connection refused");
    }) as unknown as typeof fetch);

    assert.equal(failed.available, false);
    assert.equal(failed.idle, false);
});

// ─── App integration, routes, proposals, approval boundary ────────────────

const route: FauxResponseStep = (request) => {
    const { role, text } = (() => {
        const messages = (request as { messages: readonly { role: string; content: unknown }[] })
            .messages;
        const last = messages.findLast((message) => message.role !== "system")!;
        const content =
            typeof last.content === "string"
                ? last.content
                : (last.content as { type: string; text?: string }[])
                      .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                      .join("");

        return { role: last.role, text: content };
    })();

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`saw: ${text.slice(0, 300)}`)]);
    }

    if (text.includes("fail bash")) {
        return fauxAssistantMessage([fauxToolCall("bash", { command: "false" })], {
            stopReason: "toolUse",
        });
    }

    if (text.includes("hint fail")) {
        return fauxAssistantMessage(
            [fauxToolCall("bash", { command: "echo hint-failure-marker >&2; exit 3" })],
            { stopReason: "toolUse" },
        );
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

let app: App;
let server: Server;
let base = "";
let sessionId: number;
let guestToken = "";

async function call(
    who: "owner" | "guest" | "none",
    path: string,
    options: { method?: string; body?: unknown; header?: boolean } = {},
) {
    const headers: Record<string, string> = {
        ...(who === "owner"
            ? { authorization: `Bearer ${app.config.ownerToken}` }
            : who === "guest"
              ? { authorization: `Bearer ${guestToken}` }
              : {}),
        ...(options.header === false ? {} : { "x-pocket": "1" }),
        ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    };
    const response = await fetch(`${base}/api/x/ledger/${path}`, {
        method: options.method ?? "GET",
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
    const text = await response.text();
    let data: unknown = text;

    try {
        data = JSON.parse(text);
    } catch {
        // Keep the text body.
    }

    return { status: response.status, data: data as Record<string, unknown> };
}

async function lessons(): Promise<Lesson[]> {
    return Object.values((await app.harness.snapshot(MemoryDoc, context))?.items ?? {});
}

before(async () => {
    app = await openApp(scriptedModel(route), join(root, "ledger-app"));
    sessionId = Number(await newSession(app));
    guestToken = app.config.addUser("Gale", "guest").token;
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    await app?.close();
    cleanUp();
});

test("the ledger module is on by default with opt-in settings", () => {
    const loaded = app.loader.list().find((each) => each.file === "ledger.ts");

    assert.ok(loaded, "ledger.ts is loaded");
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.title, "Run ledger");
    assert.match(loaded.summary, /^Run ledger/);
    assert.ok(app.loader.extensionNames().includes("pocket-ledger"));
    assert.ok(app.webs.match("ledger", "GET", ["summary"], owner(app)) !== undefined);

    app.setExtensionSettings(owner(app), "ledger", { retentionDays: 30 });
    assert.equal(app.ledger.bounds.retentionDays, 30);
    app.setExtensionSettings(owner(app), "ledger", { retentionDays: 90 });
    assert.equal(app.ledger.bounds.retentionDays, 90);
});

test("a real run records the run outcome, model, task kind, and tool failure", async () => {
    await say(app, sessionId as unknown as ConversationId, "fail bash");
    await app.ledger.flush();

    const summary = app.ledger.summary();
    const errors = app.ledger.errors().errors;

    assert.ok(summary.runs.total >= 1);
    assert.equal(summary.runs.failed, 0);
    assert.ok(summary.byModel.some((row) => row.model === "faux/faux-1"));
    assert.ok(summary.byTaskKind.some((row) => row.taskKind === "shell"));
    assert.ok(errors.some((group) => group.tool === "bash"));
    assert.ok(summary.runs.inputTokens + summary.runs.outputTokens > 0);
});

test("approval requests and decisions are recorded without their subject", async () => {
    const subject = "rm -rf /very/private/path";
    const asked = app.approvals.request(
        {
            id: "ledger-approval-1",
            conversationId: sessionId as unknown as ConversationId,
            taskId: "task-approval" as never,
            tool: "bash",
            subject,
            reason: "risky command",
            createdAt: Date.now(),
        },
        context,
    );

    assert.equal(await app.answerApproval("ledger-approval-1", true, owner(app)), true);
    const answer = await asked;

    assert.equal(answer.allow, true);
    await app.ledger.flush();

    const summary = app.ledger.summary();

    assert.ok(summary.approvals.requested >= 1);
    assert.ok(summary.approvals.allowed >= 1);

    const file = join(root, "ledger-app", "ledger.sqlite");
    const bytes = [file, file + "-wal"]
        .filter((path) => existsSync(path))
        .map((path) => readFileSync(path).toString("utf8"))
        .join("\n");

    assert.ok(!bytes.includes(subject));
    assert.ok(!bytes.includes("risky command"));
});

test("recall hints are appended to failed tool results only when enabled and a fix exists", async () => {
    const conversationId = sessionId as unknown as ConversationId;

    await say(app, conversationId, "hint fail");
    await app.ledger.flush();

    // A successful call of the same tool records the fix relation in the ledger's in-process map.
    app.ledger.recordToolCall({
        conversationId: sessionId,
        taskId: "fix-task",
        callId: "fix-call",
        tool: "bash",
        isError: false,
    });
    app.setExtensionSettings(owner(app), "ledger", { hints: true });

    try {
        await say(app, conversationId, "hint fail again");
        await app.ledger.flush();

        const view = await (await app.harness.conversation(conversationId, context))!.context(
            context,
        );
        const toolResults = view.messages.filter((message) => message.role === "toolResult");
        const text = JSON.stringify(toolResults.at(-1));

        assert.match(text, /\[ledger recall\]/);
        assert.match(text, /failed this way before and a later retry succeeded/);
        assert.ok(app.ledger.summary().recalls.hits >= 1);
    } finally {
        app.setExtensionSettings(owner(app), "ledger", { hints: false });
    }
});

test("deterministic review derives pending lesson, profile, and skill proposals", async () => {
    const toolError = (callId: string) =>
        app.ledger.recordToolCall({
            conversationId: sessionId,
            taskId: "seed-task",
            callId,
            tool: "bash",
            isError: true,
            diagnostics: [
                { severity: "error", code: "exit_code", message: "Command exited with code 1" },
            ],
            outputText: "fatal: not a git repository token=super-secret-value",
        } satisfies LedgerToolCallInput);

    toolError("seed-1");
    toolError("seed-2");

    app.ledger.recordRepair({
        conversationId: sessionId,
        taskId: "seed-task",
        callId: "repair-1",
        tool: "edit",
    });
    app.ledger.recordRepair({
        conversationId: sessionId,
        taskId: "seed-task",
        callId: "repair-2",
        tool: "edit",
    });

    for (const index of [1, 2]) {
        app.ledger.runStarted(sessionId, `failed-run-${String(index)}`, {
            provider: "faux",
            modelId: "faux-1",
        });
        app.ledger.runEnded(sessionId, "failed", "provider error: invalid request");
    }

    await app.ledger.flush();
    const reviewed = await app.ledger.runReview({ now: Date.now() });
    const pending = reviewed.deterministic.pending;
    const kinds = new Set(pending.map((proposal) => proposal.kind));

    assert.ok(reviewed.deterministic.created >= 1);
    assert.ok(kinds.has("memory_lesson"));
    assert.ok(kinds.has("profile_note"));
    assert.ok(kinds.has("skill_note"));
    assert.ok(!JSON.stringify(pending).includes("super-secret-value"));

    for (const proposal of pending) {
        assert.ok(!proposal.body.includes("super-secret-value"));
        assert.equal(proposal.status, "proposed");
    }

    const again = await app.ledger.runReview({ now: Date.now() });

    assert.equal(again.deterministic.created, 0);
    assert.ok(again.deterministic.unchanged >= 1);
    assert.equal((await lessons()).length, 0, "proposals are never auto-applied");
});

test("ledger routes are owner-only and owner approval applies lessons but not profile or skill notes", async () => {
    const summary = await call("owner", "summary");

    assert.equal(summary.status, 200);
    assert.equal(summary.data.ok, undefined);
    assert.equal(typeof (summary.data.runs as Record<string, unknown>).successRate, "number");
    assert.equal((await call("none", "summary")).status, 401);
    assert.equal((await call("owner", "summary", { header: false })).status, 403);
    assert.equal((await call("guest", "summary")).status, 404);
    assert.equal((await call("guest", "health")).status, 404);

    const proposals = (await call("owner", "proposals?status=proposed")).data.proposals as Record<
        string,
        unknown
    >[];
    const lessonProposal = proposals.find((proposal) => proposal.kind === "memory_lesson")!;
    const profileProposal = proposals.find((proposal) => proposal.kind === "profile_note")!;
    const skillProposal = proposals.find((proposal) => proposal.kind === "skill_note")!;

    assert.ok(lessonProposal && profileProposal && skillProposal);

    // Not the owner: refused at the route and at the service.
    assert.equal(
        (
            await call("guest", `proposals/${String(lessonProposal.id)}/approve`, {
                method: "POST",
                body: {},
            })
        ).status,
        404,
    );
    await assert.rejects(
        app.ledger.approveProposal(String(lessonProposal.id), {
            id: app.config.users.find((user) => user.role === "guest")!.id,
            name: "Gale",
        }),
        { status: 403 },
    );

    const approved = await call("owner", `proposals/${String(lessonProposal.id)}/approve`, {
        method: "POST",
        body: {},
    });

    assert.equal(approved.status, 200, JSON.stringify(approved.data));
    assert.equal((approved.data.proposal as Record<string, unknown>).status, "approved");
    assert.equal(typeof (approved.data.applied as Record<string, unknown>).lessonId, "string");

    const afterApproval = await lessons();

    assert.equal(afterApproval.length, 1);
    assert.equal(afterApproval[0]!.text, String(lessonProposal.body));
    assert.equal(afterApproval[0]!.pending, undefined);
    assert.equal(afterApproval[0]!.key, `ledger:${String(lessonProposal.id)}`);

    // Approving again is idempotent: no second lesson.
    const approvedAgain = await call("owner", `proposals/${String(lessonProposal.id)}/approve`, {
        method: "POST",
        body: {},
    });

    assert.equal(approvedAgain.status, 200);
    assert.equal((await lessons()).length, 1);

    const profileApproved = await call("owner", `proposals/${String(profileProposal.id)}/approve`, {
        method: "POST",
        body: {},
    });

    assert.equal(profileApproved.status, 200);
    assert.equal((profileApproved.data.applied as Record<string, unknown>).recorded, true);
    assert.equal((await lessons()).length, 1, "a profile note does not touch memory");
    assert.equal(
        existsSync(join(root, "ledger-app", "profiles")),
        false,
        "no profile file is created",
    );

    const rejected = await call("owner", `proposals/${String(skillProposal.id)}/reject`, {
        method: "POST",
        body: {},
    });

    assert.equal(rejected.status, 200);
    assert.equal((rejected.data.proposal as Record<string, unknown>).status, "rejected");
    assert.equal((await lessons()).length, 1, "a rejected note applies nothing");

    const rejectedAgain = await call("owner", `proposals/${String(skillProposal.id)}/reject`, {
        method: "POST",
        body: {},
    });

    assert.equal(rejectedAgain.status, 200);
    assert.equal(
        (
            await call("owner", `proposals/${String(skillProposal.id)}/approve`, {
                method: "POST",
                body: {},
            })
        ).status,
        409,
    );
    assert.equal(
        (
            await call("owner", `proposals/${String(lessonProposal.id)}/reject`, {
                method: "POST",
                body: {},
            })
        ).status,
        409,
    );

    const notes = await call("owner", "notes");

    assert.equal(notes.status, 200);
    const approvedNotes = notes.data.approved as Record<string, unknown>[];
    const changes = notes.data.changes as Record<string, unknown>[];

    assert.ok(approvedNotes.some((proposal) => proposal.id === lessonProposal.id));
    assert.ok(approvedNotes.some((proposal) => proposal.id === profileProposal.id));
    assert.ok(!approvedNotes.some((proposal) => proposal.id === skillProposal.id));
    assert.ok(changes.some((change) => change.proposalId === lessonProposal.id));
    assert.ok(changes.some((change) => change.proposalId === profileProposal.id));
    assert.ok(!changes.some((change) => change.proposalId === skillProposal.id));

    const health = await call("owner", "health");

    assert.equal(health.status, 200);
    assert.equal(health.data.open, true);
    assert.equal(health.data.ok, true);
    assert.equal(typeof (health.data.process as Record<string, unknown>).pid, "number");
    assert.ok(Array.isArray(health.data.notes));

    const weekly = await call("owner", "weekly");

    assert.equal(weekly.status, 200);
    assert.equal(Array.isArray(weekly.data.changes), true);
    assert.ok((weekly.data.changes as Record<string, unknown>[]).length >= 2);
});

test("model review routes skip cleanly without a configured local model", async () => {
    const off = await call("owner", "model-review", { method: "POST", body: {} });

    assert.equal(off.status, 200);
    assert.equal(off.data.skipped, "model review is off");

    app.setExtensionSettings(owner(app), "ledger", { modelReview: true });

    const skipped = await call("owner", "model-review", { method: "POST", body: {} });

    assert.equal(skipped.status, 200);
    assert.match(String(skipped.data.skipped), /not configured/);
    assert.equal(skipped.data.created, 0);

    const review = await call("owner", "review", { method: "POST", body: { model: true } });

    assert.equal(review.status, 200);
    assert.ok(review.data.deterministic !== null);

    app.setExtensionSettings(owner(app), "ledger", { modelReview: false });
});

// ─── CLI JSON ──────────────────────────────────────────────────────────────

function runCli(
    args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [BIN, "ledger", ...args], {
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

test("hadal ledger --json prints stable JSON for summary, errors, review, weekly, and health", async () => {
    const data = join(root, "ledger-cli");

    mkdirSync(data, { recursive: true });
    const store = new LedgerStore(join(data, "ledger.sqlite"));
    const now = Date.now();

    store.applyBatch([
        { type: "run", row: runRow({ runId: "cli-run", startedAt: now - 100, endedAt: now - 50 }) },
        {
            type: "tool",
            row: toolRow({ eventKey: "cli-e1", createdAt: now - 40 }),
        },
        {
            type: "tool",
            row: toolRow({ eventKey: "cli-e2", createdAt: now - 30 }),
        },
    ]);
    store.close();

    const summary = await runCli(["summary", "--data-dir", data, "--json"]);

    assert.equal(summary.status, 0, summary.stderr);
    const parsedSummary = JSON.parse(summary.stdout) as Record<string, unknown>;

    assert.equal(parsedSummary.ok, true);
    assert.equal(parsedSummary.schemaVersion, 1);
    assert.equal((parsedSummary.runs as Record<string, unknown>).total, 1);
    assert.equal((parsedSummary.errors as Record<string, unknown>).toolErrors, 2);

    const errors = await runCli(["errors", "--data-dir", data, "--json"]);

    assert.equal(errors.status, 0, errors.stderr);
    const parsedErrors = JSON.parse(errors.stdout) as { ok: boolean; errors: unknown[] };

    assert.equal(parsedErrors.ok, true);
    assert.equal(parsedErrors.errors.length, 1);

    const dry = await runCli(["review", "--data-dir", data, "--json", "--dry"]);

    assert.equal(dry.status, 0, dry.stderr);
    assert.equal((JSON.parse(dry.stdout) as { dry: boolean }).dry, true);

    const review = await runCli(["review", "--data-dir", data, "--json"]);

    assert.equal(review.status, 0, review.stderr);
    const parsedReview = JSON.parse(review.stdout) as {
        ok: boolean;
        created: number;
        pending: unknown[];
    };

    assert.equal(parsedReview.ok, true);
    assert.ok(parsedReview.created >= 1);
    assert.ok(parsedReview.pending.length >= 1);

    const weekly = await runCli(["weekly", "--data-dir", data, "--json"]);

    assert.equal(weekly.status, 0, weekly.stderr);
    const parsedWeekly = JSON.parse(weekly.stdout) as Record<string, unknown>;

    assert.equal(parsedWeekly.ok, true);
    assert.equal(parsedWeekly.windowDays, 7);

    const health = await runCli(["health", "--data-dir", data, "--json"]);

    assert.equal(health.status, 0, health.stderr);
    const parsedHealth = JSON.parse(health.stdout) as Record<string, unknown>;

    assert.equal(parsedHealth.ok, true);
    assert.equal(parsedHealth.open, true);
    assert.equal(typeof (parsedHealth.rows as Record<string, unknown>).proposals, "number");

    const bad = await runCli(["nonsense", "--data-dir", data, "--json"]);

    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown ledger command/);
});
