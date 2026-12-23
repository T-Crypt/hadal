// Sessions at scale, Phase 4: bulk archive counts with a dry run, archives active sessions in batches of 50 commits,
// reports skipped sessions and a failed batch without rolling back, updates tabs once per batch, respects access, and
// stays reversible with no session data deleted.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    lastText,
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
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { BulkArchiveResult } from "../src/server/commands.ts";
import { SessionActivityDoc, SessionsDoc, type SessionMeta } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const NOW = Date.UTC(2026, 11, 22, 12, 0);
const DAY = 24 * 60 * 60 * 1000;
const OLD = NOW - 40 * DAY;
const RECENT = NOW - 1 * DAY;
const BATCH = 50;

let releaseHold: (() => void) | undefined;

const route: FauxResponseStep = async (request) => {
    const { role, text } = lastText(request as never);

    if (role === "user" && text === "hold") {
        await new Promise<void>((resolve) => {
            releaseHold = resolve;
        });
    }

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
};

const model = scriptedModel(route);
let app: App;
let server: Server;
let base = "";

type Seeded = Partial<SessionMeta> & { id: number; updatedAt: number };

/** Add catalogue entries to the session catalogue, as a restart with these sessions would have stored them. */
async function seed(entries: Seeded[]): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        for (const { id, ...meta } of entries) {
            doc.items[String(id)] = {
                cwd: work,
                createdAt: meta.updatedAt,
                title: `Session ${id}`,
                ...meta,
            };
        }
    }, context);
    await until(
        () => entries.every((entry) => app.sessionMeta(entry.id as ConversationId) !== undefined),
        "the seeded sessions",
    );
}

/** Set a real session's title and move its catalogue and activity time to `at`. */
async function titleAndAge(id: ConversationId, title: string, at: number): Promise<void> {
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        assert.ok(meta, "the session is catalogued");
        meta.title = title;
        meta.updatedAt = at;
        (await tx.doc(SessionActivityDoc, id)).at = at;
    }, context);
}

const post = async (token: string, path: string, body: unknown) => {
    const response = await fetch(`${base}/api/${path}`, {
        method: "POST",
        headers: {
            authorization: `Bearer ${token}`,
            "x-pocket": "1",
            "content-type": "application/json",
        },
        body: JSON.stringify(body),
    });

    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

before(async () => {
    app = await openApp(model, join(root, "bulk-archive"), () => NOW);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    releaseHold?.();
    releaseHold = undefined;
    server.closeAllConnections();
    server.close();
    await app?.close();
    cleanUp();
});

test("a dry run counts matches by idle days, folder, model, and words and changes nothing", async () => {
    const alpha = join(root, "dry-alpha");
    const beta = join(root, "dry-beta");

    mkdirSync(alpha, { recursive: true });
    mkdirSync(beta, { recursive: true });
    const real = await newSession(app, alpha);

    await app.commands.configure(real, owner(app), {
        model: { provider: "faux", modelId: "faux-2" },
        thinkingLevel: "off",
    });
    await titleAndAge(real, "Dry bulk model match", OLD);
    await seed([
        {
            id: 100_001,
            title: "Dry bulk alpha old",
            cwd: alpha,
            updatedAt: OLD,
        },
        {
            id: 100_002,
            title: "Dry bulk beta old",
            cwd: beta,
            updatedAt: OLD,
        },
        {
            id: 100_003,
            title: "Dry bulk alpha recent",
            cwd: alpha,
            updatedAt: RECENT,
        },
        {
            id: 100_004,
            title: "Dry bulk already archived",
            cwd: alpha,
            archived: true,
            updatedAt: OLD,
        },
        {
            id: 100_005,
            title: "Dry bulk another old",
            cwd: work,
            updatedAt: OLD,
        },
    ]);

    const catalogue = JSON.stringify(app.sessionCatalogue());
    const dry = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        q: "dry bulk",
        olderThanDays: 30,
    });
    const result = dry.body as unknown as BulkArchiveResult;

    assert.equal(dry.status, 200);
    assert.equal(result.dryRun, true);
    assert.equal(result.matched, 4, "four active old sessions match; recent and archived do not");
    assert.equal(result.eligible, 4);
    assert.equal(result.archived, 0);
    assert.deepEqual(result.archivedIds, []);
    assert.equal(result.batches, 0);
    assert.equal(result.remaining, 4);
    assert.equal(result.remainingIds.length, 4);
    assert.equal(JSON.stringify(app.sessionCatalogue()), catalogue, "a dry run changes nothing");

    const byFolder = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        folder: "dry-beta",
        olderThanDays: 30,
    });

    assert.equal((byFolder.body as unknown as BulkArchiveResult).matched, 1);
    assert.deepEqual((byFolder.body as unknown as BulkArchiveResult).remainingIds, [100_002]);

    const byModel = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        model: "faux-2",
        olderThanDays: 30,
    });

    assert.deepEqual((byModel.body as unknown as BulkArchiveResult).remainingIds, [Number(real)]);

    const byWords = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        q: "alpha recent",
    });

    assert.deepEqual((byWords.body as unknown as BulkArchiveResult).remainingIds, [100_003]);

    const none = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        q: "no-such-bulk-session",
    });

    assert.deepEqual(none.body, {
        dryRun: true,
        matched: 0,
        skipped: { busy: 0, repeating: 0 },
        eligible: 0,
        archived: 0,
        archivedIds: [],
        batches: 0,
        remaining: 0,
        remainingIds: [],
    });
    assert.equal(JSON.stringify(app.sessionCatalogue()), catalogue, "empty matches change nothing");

    const badDays = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: true,
        olderThanDays: -1,
    });
    const badDryRun = await post(app.config.ownerToken, "sessions/archive", {
        dryRun: "yes",
    });

    assert.equal(badDays.status, 400);
    assert.equal(badDryRun.status, 400);
});

test("500 sessions archive in batches of 50 commits and tabs update once per batch", async () => {
    const folder = join(root, "bulk-500");
    const entries = Array.from({ length: 500 }, (_, index) => ({
        id: 200_001 + index,
        title: `Bulk 500 ${index}`,
        cwd: folder,
        updatedAt: OLD - index,
    }));

    mkdirSync(folder, { recursive: true });
    await seed(entries);

    const tab = fakeTab(undefined, owner(app));
    const baseline = app.sessionList(owner(app)).archived.count;
    const original = app.harness.commit.bind(app.harness);
    let commits = 0;

    app.harness.commit = ((...args: Parameters<typeof original>) => {
        commits += 1;

        return original(...args);
    }) as typeof original;

    try {
        await app.attach(tab.client);
        tab.events.splice(0);
        const result = (
            await post(app.config.ownerToken, "sessions/archive", {
                folder: "bulk-500",
                olderThanDays: 30,
            })
        ).body as unknown as BulkArchiveResult;

        assert.equal(result.matched, 500);
        assert.equal(result.eligible, 500);
        assert.equal(result.archived, 500);
        assert.equal(result.archivedIds.length, 500);
        assert.equal(result.batches, 10);
        assert.equal(result.remaining, 0);
        assert.deepEqual(result.remainingIds, []);
        assert.equal(result.error, undefined);
        assert.equal(commits, 10, "one commit per batch of 50, not one per session");
        assert.ok(
            entries.every(
                (entry) => app.sessionMeta(entry.id as ConversationId)?.archived === true,
            ),
        );

        const sends = tab.events.filter((event) => event.event === "sessions");
        const initialActive = baseline;

        assert.equal(sends.length, 10, "one sessions event per batch, not one per session");
        assert.equal(
            tab.events.filter((event) => event.event === "session-touched").length,
            0,
            "archiving does not send session-touched",
        );
        sends.forEach((event, index) => {
            const list = event.data as unknown as {
                sessions: { id: number; cwd?: string }[];
                archived: { count: number };
            };
            const done = index * BATCH + BATCH;

            assert.equal(
                list.sessions.filter((session) => session.cwd === folder).length,
                500 - done,
                `active list after batch ${index + 1}`,
            );
            assert.equal(list.archived.count, initialActive + done);
        });
    } finally {
        app.harness.commit = original;
        app.detach(tab.client);
    }
});

test("a failed batch keeps finished batches archived and reports what was done and what remains", async () => {
    const folder = join(root, "bulk-failure");
    const entries = Array.from({ length: 500 }, (_, index) => ({
        id: 300_001 + index,
        title: `Bulk failure ${index}`,
        cwd: folder,
        updatedAt: OLD - index,
    }));

    mkdirSync(folder, { recursive: true });
    await seed(entries);

    const original = app.harness.commit.bind(app.harness);
    let commits = 0;

    app.harness.commit = ((...args: Parameters<typeof original>) => {
        commits += 1;

        if (commits === 3) {
            return Promise.reject(new Error("disk full"));
        }

        return original(...args);
    }) as typeof original;

    let result: BulkArchiveResult;

    try {
        result = (
            await post(app.config.ownerToken, "sessions/archive", {
                folder: "bulk-failure",
                olderThanDays: 30,
            })
        ).body as unknown as BulkArchiveResult;
    } finally {
        app.harness.commit = original;
    }

    assert.equal(result.archived, 100, "the first two batches stay archived");
    assert.equal(result.batches, 2);
    assert.equal(result.remaining, 400);
    assert.equal(result.remainingIds.length, 400);
    assert.match(result.error ?? "", /disk full/);
    assert.ok(
        result.archivedIds.every((id) => app.sessionMeta(id as ConversationId)?.archived === true),
    );
    assert.ok(
        result.remainingIds.every((id) => app.sessionMeta(id as ConversationId)?.archived !== true),
    );
    assert.equal(
        new Set([...result.archivedIds, ...result.remainingIds]).size,
        500,
        "every eligible session is reported as archived or remaining",
    );
    assert.equal(app.sessionCatalogue()[String(entries[0]!.id)] !== undefined, true);
});

test("scoped people archive only what they can see and viewers cannot bulk archive", async () => {
    const folder = join(root, "bulk-access");
    const ids = [400_001, 400_002, 400_003, 400_004];

    mkdirSync(folder, { recursive: true });
    await seed(
        ids.map((id, index) => ({
            id,
            title: `Access bulk ${index}`,
            cwd: folder,
            updatedAt: OLD - index,
        })),
    );

    const scoped = app.config.addUser("Sam", "guest", ["400001", "400003"]);
    const viewer = app.config.addUser("Vee", "viewer");

    try {
        const dry = await post(scoped.token, "sessions/archive", {
            dryRun: true,
            folder: "bulk-access",
        });
        const dryResult = dry.body as unknown as BulkArchiveResult;

        assert.equal(dry.status, 200);
        assert.equal(dryResult.matched, 2);
        assert.deepEqual(dryResult.remainingIds, [400_001, 400_003]);

        const run = await post(scoped.token, "sessions/archive", {
            folder: "bulk-access",
        });
        const runResult = run.body as unknown as BulkArchiveResult;

        assert.equal(run.status, 200);
        assert.equal(runResult.archived, 2);
        assert.deepEqual([...runResult.archivedIds].sort(), [400_001, 400_003]);
        assert.equal(app.sessionMeta(400_002 as ConversationId)?.archived, undefined);
        assert.equal(app.sessionMeta(400_004 as ConversationId)?.archived, undefined);
        assert.equal(app.sessionMeta(400_001 as ConversationId)?.archived, true);
        assert.equal(app.sessionMeta(400_003 as ConversationId)?.archived, true);

        const other = await post(scoped.token, "sessions/archive", {
            dryRun: true,
            q: "Access bulk 1",
        });

        assert.equal((other.body as unknown as BulkArchiveResult).matched, 0);

        assert.equal((await post(viewer.token, "sessions/archive", { dryRun: true })).status, 403);
        assert.equal((await post(viewer.token, "sessions/archive", {})).status, 403);
    } finally {
        app.config.removeUser(scoped.user.id);
        app.config.removeUser(viewer.user.id);
    }
});

test("busy, repeating-schedule, recent, archived, and Lantern sessions are skipped and reported", async () => {
    const prefix = "Safeguards bulk";
    const normal = await newSession(app);
    const recent = await newSession(app);
    const busy = await newSession(app);
    const repeating = await newSession(app);
    const once = await newSession(app);
    const already = await newSession(app);
    const lantern = await app.pip.ensure(owner(app));

    await titleAndAge(normal, `${prefix} normal`, OLD);
    await titleAndAge(recent, `${prefix} recent`, RECENT);
    await titleAndAge(lantern, `${prefix} lantern`, OLD);
    await app.commands.updateSession(already, owner(app), { title: `${prefix} already` });
    await app.commands.updateSession(already, owner(app), { archived: true });
    await titleAndAge(already, `${prefix} already`, OLD);
    await app.schedules.add(repeating, { when: "every 10m", text: "ping", zone: "UTC" });
    await app.schedules.add(once, { when: "in 10m", text: "once", zone: "UTC" });
    await titleAndAge(repeating, `${prefix} repeating`, OLD);
    await titleAndAge(once, `${prefix} once`, OLD);

    const { submissionId } = await app.commands.submit(busy, owner(app), {
        text: "hold",
        requestId: crypto.randomUUID(),
    });

    await until(() => app.isBusy(busy) && releaseHold !== undefined, "the busy run");
    await titleAndAge(busy, `${prefix} busy`, OLD);

    try {
        const dry = await post(app.config.ownerToken, "sessions/archive", {
            dryRun: true,
            q: prefix,
            olderThanDays: 30,
        });
        const dryResult = dry.body as unknown as BulkArchiveResult;

        assert.equal(
            dryResult.matched,
            4,
            "normal, busy, repeating, and once match; recent, archived, and Lantern do not",
        );
        assert.deepEqual(dryResult.skipped, { busy: 1, repeating: 1 });
        assert.equal(dryResult.eligible, 2);
        assert.deepEqual([...dryResult.remainingIds].sort(), [Number(normal), Number(once)].sort());
        assert.equal(app.sessionMeta(normal)?.archived, undefined);

        const result = (
            await post(app.config.ownerToken, "sessions/archive", {
                q: prefix,
                olderThanDays: 30,
            })
        ).body as unknown as BulkArchiveResult;

        assert.equal(result.matched, 4);
        assert.deepEqual(result.skipped, { busy: 1, repeating: 1 });
        assert.equal(result.eligible, 2);
        assert.equal(result.archived, 2);
        assert.equal(result.batches, 1);
        assert.deepEqual([...result.archivedIds].sort(), [Number(normal), Number(once)].sort());
        assert.equal(app.sessionMeta(normal)?.archived, true);
        assert.equal(app.sessionMeta(once)?.archived, true);
        assert.equal(app.sessionMeta(busy)?.archived, undefined);
        assert.equal(app.sessionMeta(repeating)?.archived, undefined);
        assert.equal(app.sessionMeta(recent)?.archived, undefined);
        assert.equal(app.sessionMeta(lantern)?.archived, undefined);
        assert.equal(app.sessionMeta(already)?.archived, true);
        assert.equal(app.isBusy(busy), true);
        assert.equal(
            (await app.schedules.list(repeating)).length,
            1,
            "archiving skips but cancels no schedule",
        );
    } finally {
        releaseHold?.();
        releaseHold = undefined;
        await (await app.harness.submission(submissionId, context))!.wait(context);

        for (const id of [repeating, once]) {
            for (const item of await app.schedules.list(id)) {
                await app.schedules.cancel(id, item.id);
            }
        }
    }
});

test("folder-lock seals stay, nothing is deleted, and archiving is reversible with unarchive", async () => {
    const vault = join(root, "bulk-sealed");

    mkdirSync(vault, { recursive: true });
    const sealed = await newSession(app, vault);
    const keep = await newSession(app);

    await say(app, keep, "keep this message");
    await titleAndAge(sealed, "Sealed bulk session", OLD);
    await titleAndAge(keep, "Keep bulk session", OLD);
    await app.lockFolder(owner(app), vault);

    const entries = (await app.transcripts.allEntries(keep, true)).length;
    const agent = JSON.stringify(await app.harness.snapshot(AgentDoc, keep, context));
    const updatedAt = app.sessionMeta(keep)!.updatedAt;
    const catalogueSize = Object.keys(app.sessionCatalogue()).length;

    try {
        assert.equal(app.sealedConversation(sealed), true);

        const result = (
            await post(app.config.ownerToken, "sessions/archive", {
                q: "bulk session",
                olderThanDays: 30,
            })
        ).body as unknown as BulkArchiveResult;

        assert.deepEqual([...result.archivedIds].sort(), [Number(sealed), Number(keep)].sort());
        assert.equal(app.sessionMeta(sealed)?.archived, true);
        assert.equal(app.sealedConversation(sealed), true, "archiving keeps the folder-lock seal");
        assert.equal(app.sessionMeta(keep)?.archived, true);
        assert.equal(app.sessionMeta(keep)?.updatedAt, updatedAt, "archiving does not move it");
        assert.equal((await app.transcripts.allEntries(keep, true)).length, entries);
        assert.equal(
            JSON.stringify(await app.harness.snapshot(AgentDoc, keep, context)),
            agent,
            "the session's documents stay as they were",
        );
        assert.equal(
            Object.keys(app.sessionCatalogue()).length,
            catalogueSize,
            "no session was deleted",
        );

        const restored = await post(app.config.ownerToken, `sessions/${Number(keep)}`, {
            archived: false,
        });

        assert.equal(restored.status, 200);
        assert.equal(app.sessionMeta(keep)?.archived, false);
        assert.equal(
            app.sessionList(owner(app)).sessions.some((session) => session.id === Number(keep)),
            true,
            "unarchive brings the session back to the active list",
        );
        assert.equal(
            app.sessionList(owner(app)).sessions.some((session) => session.id === Number(sealed)),
            false,
        );
    } finally {
        app.unlockFolder(owner(app), vault);
    }
});
