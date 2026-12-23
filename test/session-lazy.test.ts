// Sessions at scale, Phase 3: startup reads heavy documents only for active or busy archived sessions, idle archived
// rooms load on demand, and spend uses counted totals for cold conversations with one bounded reconciliation.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    home,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { AgentDoc, type ConversationId, LiveDoc, UsageDoc } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { PocketApp } from "../src/server/app.ts";
import {
    AuthorsDoc,
    ChatDoc,
    RunFailureDoc,
    SessionsDoc,
    SessionActivityDoc,
    SpendDoc,
    SubagentsDoc,
} from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";
import { RECONCILE_LIMIT } from "../src/server/spend.ts";

const BASELINE = 1_800_000_000_000;

const HEAVY = [
    "pi.agent",
    "pocket.chat",
    "pocket.authors",
    "pocket.subagents",
    "pocket.background",
    "pocket.run-failure",
];

type Read = { kind: string; scope: string; conversationId?: number };
const reads: Read[] = [];
const originalFindDocument = SqliteStorage.prototype.findDocument;

function patchReads(): void {
    SqliteStorage.prototype.findDocument = async function (
        this: SqliteStorage,
        address: Parameters<SqliteStorage["findDocument"]>[0],
        at: Parameters<SqliteStorage["findDocument"]>[1],
        readContext: Parameters<SqliteStorage["findDocument"]>[2],
    ) {
        reads.push({
            kind: address.kind,
            scope: address.scope.kind,
            ...(address.scope.kind === "conversation"
                ? { conversationId: Number(address.scope.conversationId) }
                : {}),
        });

        return originalFindDocument.call(this, address, at, readContext);
    };
}

function restoreReads(): void {
    SqliteStorage.prototype.findDocument = originalFindDocument;
}

const countReads = (kind: string, ids?: ReadonlySet<number>) =>
    reads.filter(
        (read) =>
            read.kind === kind &&
            (ids === undefined ||
                (read.conversationId !== undefined && ids.has(read.conversationId))),
    ).length;

const readIds = (kinds: readonly string[]) =>
    new Set(
        reads
            .filter((read) => kinds.includes(read.kind) && read.conversationId !== undefined)
            .map((read) => read.conversationId!),
    );

type Spec = {
    title?: string;
    archived?: boolean;
    updatedAt?: number;
    activity?: number;
    model?: string;
    chat?: string;
    chatAt?: number;
    authorEntry?: string;
    author?: string;
    failure?: string;
    busy?: boolean;
    usage?: number;
    counted?: number;
    subagents?: { name: string; conversationId: number }[];
};

/** Seed conversations with the documents they need, in two commits: conversations and docs, then catalogue and spend. */
async function seed(app: App, specs: Spec[]): Promise<ConversationId[]> {
    const made = await app.harness.commit(async (tx) => {
        const ids: ConversationId[] = [];

        for (const spec of specs) {
            const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

            ids.push(id);

            if (spec.model !== undefined) {
                const agent = await tx.doc(AgentDoc, id);

                agent.model = { provider: "faux", modelId: spec.model };
                agent.thinkingLevel = "off";
                agent.cwd = work;
            }

            if (spec.chat !== undefined) {
                const chat = await tx.doc(ChatDoc, id);
                const at = spec.chatAt ?? spec.updatedAt ?? BASELINE;

                chat.messages.push({
                    id: `m-${String(id)}`,
                    userId: "owner",
                    name: "Owner",
                    text: spec.chat,
                    at,
                });
            }

            if (spec.authorEntry !== undefined && spec.author !== undefined) {
                (await tx.doc(AuthorsDoc, id)).entries[spec.authorEntry] = spec.author;
            }

            if (spec.failure !== undefined) {
                (await tx.doc(RunFailureDoc, id)).text = spec.failure;
            }

            if (spec.subagents !== undefined) {
                const doc = await tx.doc(SubagentsDoc, id);

                for (const { name, conversationId } of spec.subagents) {
                    doc.agents[name] = {
                        conversationId: conversationId as ConversationId,
                        reported: [],
                    };
                }
            }

            if (spec.busy === true) {
                const live = await tx.doc(LiveDoc, id);

                live.run = {
                    taskId: (900_000 + Number(id)) as never,
                    inputs: [],
                    turns: 0,
                };
            }

            if (spec.usage !== undefined) {
                const usage = await tx.doc(UsageDoc, id);

                usage.models["faux/faux-1"] = {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: {
                        input: 0,
                        output: spec.usage,
                        cacheRead: 0,
                        cacheWrite: 0,
                        total: spec.usage,
                    },
                } as never;
            }
        }

        return ids;
    }, context);

    await app.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        const spend = await tx.doc(SpendDoc);

        for (const [index, spec] of specs.entries()) {
            const id = made[index]!;
            const at = spec.updatedAt ?? BASELINE;

            sessions.items[String(id)] = {
                title: spec.title ?? `Session ${String(id)}`,
                cwd: work,
                createdAt: at,
                updatedAt: at,
                ...(spec.archived === true ? { archived: true } : {}),
            };
            (await tx.doc(SessionActivityDoc, id)).at = spec.activity ?? at;

            if (spec.failure !== undefined) {
                const submission = await tx.createSubmission({
                    conversationId: id,
                    type: "input",
                    status: "queued",
                    requestId: `u:test:${String(id)}`,
                });

                tx.settleSubmission(submission.id, {
                    status: "unanswered",
                    reason: "model_error",
                    detail: spec.failure,
                });
            }

            if (spec.counted !== undefined) {
                spend.counted[String(id)] = spec.counted;
            }
        }
    }, context);

    return made;
}

function openTracked(dataDir: string, log?: (line: string) => void): Promise<App> {
    const model = scriptedModel();

    return PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: log ?? (() => {}),
        configureModels: (models) => models.registerNativeProvider(model.provider),
        home,
    });
}

function startServer(app: App): Promise<{ server: Server; base: string }> {
    return new Promise((resolve) => {
        const server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );

        server.listen(0, "127.0.0.1", () => {
            const address = server.address() as { port: number };

            resolve({ server, base: `http://127.0.0.1:${address.port}` });
        });
    });
}

before(() => {
    patchReads();
});

after(() => {
    restoreReads();
    cleanUp();
});

test("1,000 archived and 10 active: startup reads heavy documents for 10 rooms and LiveDoc for every conversation", async () => {
    const dataDir = join(root, "lazy-1000");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const activeSpecs: Spec[] = Array.from({ length: 10 }, (_, index) => ({
        title: `Active ${index}`,
        updatedAt: BASELINE + index,
        model: "faux-1",
        chat: `active ${index}`,
    }));
    const archivedSpecs: Spec[] = Array.from({ length: 1000 }, (_, index) => ({
        title: `Archived ${index}`,
        archived: true,
        updatedAt: BASELINE - index,
    }));
    const ids = await seed(seedApp, [...activeSpecs, ...archivedSpecs]);
    const active = new Set(ids.slice(0, 10).map(Number));
    const archived = new Set(ids.slice(10).map(Number));

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        assert.equal(countReads("pi.live"), 1010, "LiveDoc was read for every conversation");
        assert.ok(
            [...active, ...archived].every((id) =>
                reads.some((read) => read.kind === "pi.live" && read.conversationId === id),
            ),
        );
        assert.deepEqual(
            readIds(HEAVY),
            active,
            "heavy documents were read only for the 10 active rooms",
        );

        for (const kind of HEAVY) {
            assert.equal(countReads(kind, active), 10, `${kind} reads once per active room`);
            assert.equal(countReads(kind, archived), 0, `${kind} skips archived rooms`);
        }

        assert.equal(countReads("pi.usage", active), 10, "UsageDoc read for active sessions");
        assert.ok(
            countReads("pi.usage", archived) <= RECONCILE_LIMIT,
            "cold spend reconciliation stays bounded",
        );
        assert.equal(
            countReads("pi.usage"),
            10 + Math.min(RECONCILE_LIMIT, 1000),
            "one bounded reconciliation reads the newest cold usage documents",
        );

        const tab = fakeTab(undefined, owner(app));

        reads.length = 0;
        await app.attach(tab.client);
        const list = tab.last("sessions") as {
            sessions: { id: number }[];
            archived: { count: number; newestAt: number | null };
        };

        assert.equal(list.sessions.length, 10);
        assert.equal(list.archived.count, 1000);
        assert.equal(list.archived.newestAt, BASELINE);
        assert.equal(readIds(HEAVY).size, 0, "the session list does not read archived rooms");
        assert.equal(countReads("pi.usage"), 0, "the session list reads no usage");
        app.detach(tab.client);

        const page = app.archivedPage(owner(app));

        assert.equal(page.sessions.length, 50);
        assert.equal(page.total, 1000);
        assert.equal(readIds(HEAVY).size, 0, "an archive page reads no archived room");
    } finally {
        await app.close();
    }
});

test("a busy archived session still gets its agent, chat, and failure state", async () => {
    const dataDir = join(root, "lazy-busy");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const [busyId, idleId] = (await seed(seedApp, [
        {
            title: "Busy archived",
            archived: true,
            updatedAt: BASELINE + 10,
            model: "faux-2",
            chat: "busy chat",
            chatAt: BASELINE + 9,
            failure: "a stale line",
            busy: true,
        },
        {
            title: "Idle archived",
            archived: true,
            updatedAt: BASELINE + 5,
            model: "faux-1",
            chat: "idle chat",
            failure: "the idle failure",
        },
    ])) as [ConversationId, ConversationId];

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        assert.equal(app.isBusy(busyId), true);
        assert.equal(countReads("pi.agent", new Set([Number(busyId)])), 1);
        assert.equal(countReads("pocket.chat", new Set([Number(busyId)])), 1);
        assert.equal(countReads("pocket.run-failure", new Set([Number(busyId)])), 1);
        assert.equal(countReads("pi.agent", new Set([Number(idleId)])), 0);
        assert.equal(countReads("pocket.chat", new Set([Number(idleId)])), 0);
        assert.equal(countReads("pocket.run-failure", new Set([Number(idleId)])), 0);

        const page = app.archivedPage(owner(app));
        const busy = page.sessions.find((row) => row.id === Number(busyId))!;
        const idle = page.sessions.find((row) => row.id === Number(idleId))!;

        assert.equal(busy.model, "faux-2");
        assert.equal(busy.chatAt, BASELINE + 9);
        assert.equal(busy.busy, true);
        assert.equal(busy.failed, undefined, "a run still going shows no failure");
        assert.equal(idle.model, undefined, "an idle archived row loads its model on open");
        assert.equal(idle.failed, undefined);
        await until(
            async () =>
                (await app.harness.snapshot(RunFailureDoc, busyId, context))?.text === undefined,
            "the stale failure line of the busy run cleared",
        );
        assert.equal(
            (await app.harness.snapshot(RunFailureDoc, idleId, context))?.text,
            "the idle failure",
            "the idle session's failure record was not read or changed",
        );

        const tab = fakeTab(idleId, owner(app));

        await app.attach(tab.client);
        assert.ok(
            tab.events.some((event) => event.event === "view"),
            "the idle room opens on demand",
        );
        const opened = app
            .archivedPage(owner(app))
            .sessions.find((row) => row.id === Number(idleId))!;

        assert.equal(opened.model, "faux-1");
        assert.equal(opened.failed, true);
        assert.equal(opened.failure, "the idle failure");
        assert.equal(opened.chatAt, BASELINE + 5);
        app.detach(tab.client);
    } finally {
        await app.close();
    }
});

test("spend totals match the old path, including uncounted usage reconciliation", async () => {
    const dataDir = join(root, "lazy-spend");
    const logged: string[] = [];
    const seedApp = await openTracked(dataDir);
    const alex = seedApp.config.addUser("Alex", "guest").user;
    const ownerId = owner(seedApp).id;
    const ids = await seed(seedApp, [
        {
            title: "Active owes",
            updatedAt: BASELINE + 40,
            authorEntry: "1",
            author: alex.id,
            usage: 2,
            counted: 1.5,
        },
        {
            title: "Cold stale",
            archived: true,
            updatedAt: BASELINE + 30,
            authorEntry: "1",
            author: alex.id,
            usage: 3,
            counted: 2.5,
        },
        {
            title: "Cold exact",
            archived: true,
            updatedAt: BASELINE + 20,
            authorEntry: "1",
            author: ownerId,
            usage: 4,
            counted: 4,
        },
        {
            title: "Busy archived owes",
            archived: true,
            updatedAt: BASELINE + 10,
            authorEntry: "1",
            author: ownerId,
            usage: 1,
            counted: 0,
            busy: true,
        },
    ]);

    await seedApp.harness.commit(async (tx) => {
        const spend = await tx.doc(SpendDoc);

        spend.people[alex.id] = 4;
        spend.people[ownerId] = 4;
    }, context);
    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir, (line) => logged.push(line));

    try {
        const [active, coldStale, coldExact, busy] = ids as [
            ConversationId,
            ConversationId,
            ConversationId,
            ConversationId,
        ];

        // Old path: active owes 0.5 to Alex; busy owes 1 to the owner; cold stale owes 0.5 to Alex (from its authors
        // document, as startup reads it), and cold exact owes nothing.
        assert.equal(app.spend.sessionSpent(active), 2);
        assert.equal(app.spend.sessionSpent(coldStale), 3);
        assert.equal(app.spend.sessionSpent(coldExact), 4);
        assert.equal(app.spend.sessionSpent(busy), 1);
        assert.equal(app.spend.personSpent(alex.id), 5);
        assert.equal(app.spend.personSpent(ownerId), 5);

        const summary = app.spend.summary(owner(app));

        assert.equal(summary.total, 10);
        assert.deepEqual(
            Object.fromEntries(summary.sessions.map((session) => [session.id, session.spent])),
            {
                [Number(active)]: 2,
                [Number(coldStale)]: 3,
                [Number(coldExact)]: 4,
                [Number(busy)]: 1,
            },
        );
        const stored = await app.harness.snapshot(SpendDoc, context);

        assert.equal(stored?.counted[String(coldStale)], 3);
        assert.equal(stored?.people[alex.id], 5);
        assert.equal(stored?.people[ownerId], 5);
        assert.ok(
            logged.some((line) =>
                /Spend reconciliation checked 2 cold conversation\(s\): found \$0\.50 uncounted in 1/.test(
                    line,
                ),
            ),
            `the reconciliation logged what it found: ${logged.join(" | ")}`,
        );
        assert.equal(
            countReads("pi.usage", new Set([Number(coldStale)])),
            1,
            "cold stale usage read once by reconciliation",
        );
        assert.equal(countReads("pi.usage", new Set([Number(coldExact)])), 1);
        assert.equal(
            countReads("pocket.authors", new Set([Number(coldExact)])),
            0,
            "cold usage with no difference did not load its room",
        );
        assert.equal(
            countReads("pi.agent", new Set([Number(coldStale)])),
            0,
            "reconciling uncounted usage did not load the cold room",
        );
    } finally {
        await app.close();
    }
});

test("opening an all-archived-idle session loads room documents once and keeps its state", async () => {
    const dataDir = join(root, "lazy-open");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const [target, other] = (await seed(seedApp, [
        {
            title: "Cold target",
            archived: true,
            updatedAt: BASELINE + 2,
            model: "faux-2",
            chat: "hello from the archive",
            failure: "failed before archiving",
            authorEntry: "1",
            author: owner(seedApp).id,
        },
        {
            title: "Other cold",
            archived: true,
            updatedAt: BASELINE + 1,
            model: "faux-1",
        },
    ])) as [ConversationId, ConversationId];

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        const targetIds = new Set([Number(target)]);

        assert.equal(readIds(HEAVY).size, 0, "no archived room loaded at startup");

        const room = await app.room(target);

        assert.equal(room.chat.length, 1);
        assert.equal(room.chat[0]?.text, "hello from the archive");
        assert.equal(room.authors["1"], owner(app).id);

        for (const kind of HEAVY) {
            assert.equal(countReads(kind, targetIds), 1, `${kind} read once when the room opens`);
        }

        assert.equal(countReads("pi.agent", new Set([Number(other)])), 0);

        const listReads = reads.length;
        const again = await app.room(target);

        assert.equal(again, room, "a second open reuses the room");
        assert.equal(reads.length, listReads, "a second open reads nothing again");
        assert.equal(
            app.archivedPage(owner(app)).sessions.find((row) => row.id === Number(target))?.failure,
            "failed before archiving",
        );

        const heavyBefore = HEAVY.map((kind) => countReads(kind));
        const tab = fakeTab(target, owner(app));

        await app.attach(tab.client);
        assert.ok(tab.events.some((event) => event.event === "view"));
        assert.ok(
            tab.events.some(
                (event) =>
                    event.event === "chat" &&
                    (event.data.messages as { text: string }[] | undefined)?.[0]?.text ===
                        "hello from the archive",
            ),
        );
        assert.deepEqual(
            HEAVY.map((kind) => countReads(kind)),
            heavyBefore,
            "attaching to an open room reads no heavy document again",
        );
        app.detach(tab.client);
    } finally {
        await app.close();
    }
});

test("a failed cold room load leaves no cache behind, and a retry loads it", async () => {
    const dataDir = join(root, "lazy-failure");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const [id] = (await seed(seedApp, [
        {
            title: "Retry cold",
            archived: true,
            updatedAt: BASELINE,
            model: "faux-2",
            chat: "retry chat",
            failure: "retry failure",
        },
    ])) as [ConversationId];

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        const original = app.harness.snapshot;
        const snapshot = original.bind(app.harness) as (...args: unknown[]) => Promise<unknown>;
        let fail = true;
        let agentAttempts = 0;

        app.harness.snapshot = (async (...args: unknown[]) => {
            if (args[0] === AgentDoc && args[1] === id) {
                agentAttempts++;

                if (fail) {
                    fail = false;

                    throw new Error("corrupt room document");
                }
            }

            return snapshot(...args);
        }) as typeof app.harness.snapshot;

        try {
            await assert.rejects(app.room(id), /corrupt room document/);
            assert.equal(app.openRoom(id), undefined, "the failed room is not cached");
            const room = await app.room(id);

            assert.equal(room.chat[0]?.text, "retry chat");
            const row = app
                .archivedPage(owner(app))
                .sessions.find((each) => each.id === Number(id))!;

            assert.equal(row.model, "faux-2");
            assert.equal(row.failure, "retry failure");
            assert.equal(agentAttempts, 2, "the failed load and the retry each tried the agent");
            assert.equal(countReads("pi.agent", new Set([Number(id)])), 1);
        } finally {
            app.harness.snapshot = original;
        }
    } finally {
        await app.close();
    }
});

test("scoped access: opening an allowed archived session loads it, and a hidden one stays unread", async () => {
    const dataDir = join(root, "lazy-scope");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const [allowed, hidden] = (await seed(seedApp, [
        {
            title: "Allowed archive",
            archived: true,
            updatedAt: BASELINE + 2,
            model: "faux-2",
            chat: "allowed chat",
        },
        {
            title: "Hidden archive",
            archived: true,
            updatedAt: BASELINE + 1,
            model: "faux-1",
            chat: "hidden chat",
        },
    ])) as [ConversationId, ConversationId];
    const guest = seedApp.config.addUser("Sam", "guest", [String(allowed)]);

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        const { server, base } = await startServer(app);

        try {
            const call = async (token: string, path: string) => {
                const response = await fetch(`${base}/api/${path}`, {
                    headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
                });

                return {
                    status: response.status,
                    body: (await response.json()) as Record<string, unknown>,
                };
            };

            const denied = await call(guest.token, `sessions/${String(hidden)}`);

            assert.equal(denied.status, 404);
            assert.equal(readIds(HEAVY).size, 0, "a hidden session loads no room documents");
            const fetched = await call(guest.token, `sessions/${String(allowed)}`);

            assert.equal(fetched.status, 200);
            assert.equal(fetched.body.id, Number(allowed));
            assert.equal(fetched.body.model, "faux-2", "an allowed session loads its room row");
            assert.equal(readIds(HEAVY).has(Number(allowed)), true);
            assert.equal(readIds(HEAVY).has(Number(hidden)), false);

            reads.length = 0;
            const allowedTab = fakeTab(allowed, guest.user);
            const hiddenTab = fakeTab(hidden, guest.user);

            await app.attach(allowedTab.client);
            await app.attach(hiddenTab.client);
            await until(
                () => hiddenTab.events.some((event) => event.event === "missing"),
                "the hidden session to be refused",
            );
            assert.ok(
                allowedTab.events.some((event) => event.event === "view"),
                "the allowed archived session opens",
            );
            assert.equal(readIds(HEAVY).has(Number(hidden)), false);
            assert.equal(readIds(HEAVY).has(Number(allowed)), false, "already loaded once");
            app.detach(allowedTab.client);
            app.detach(hiddenTab.client);
        } finally {
            server.closeAllConnections();
            server.close();
        }
    } finally {
        await app.close();
    }
});

test("empty archive: startup reads active rooms and keeps the archive empty", async () => {
    const dataDir = join(root, "lazy-empty");
    const seedApp = await openApp(scriptedModel(), dataDir);
    const [one, two] = (await seed(seedApp, [
        { title: "Active one", updatedAt: BASELINE + 2, model: "faux-1" },
        { title: "Active two", updatedAt: BASELINE + 1, model: "faux-2" },
    ])) as [ConversationId, ConversationId];

    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        const active = new Set([Number(one), Number(two)]);

        assert.deepEqual(readIds(HEAVY), active);
        assert.equal(countReads("pi.usage", active), 2);
        assert.equal(countReads("pi.usage"), 2, "no cold reconciliation reads");
        assert.deepEqual(app.archivedPage(owner(app)), {
            sessions: [],
            next: null,
            total: 0,
            newestAt: null,
        });
        assert.deepEqual(app.sessionList(owner(app)).archived, { count: 0, newestAt: null });
        assert.equal(app.sessionList(owner(app)).sessions.length, 2);
    } finally {
        await app.close();
    }
});

test("a misconfigured archived catalogue entry with no conversation opens without loading documents", async () => {
    const dataDir = join(root, "lazy-missing-conversation");
    const seedApp = await openApp(scriptedModel(), dataDir);

    await seedApp.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items["999999"] = {
            title: "No conversation",
            cwd: work,
            createdAt: BASELINE,
            updatedAt: BASELINE,
            archived: true,
        };
    }, context);
    await seedApp.close();

    reads.length = 0;
    const app = await openTracked(dataDir);

    try {
        const row = await app.sessionSummaryLoaded(
            owner(app),
            999_999 as unknown as ConversationId,
        );

        assert.equal(row?.title, "No conversation");
        assert.equal(row?.model, undefined);
        assert.equal(readIds(HEAVY).size, 0);
    } finally {
        await app.close();
    }
});
