// Sessions at scale, Phase 1 on the server: the wire list carries active rows only plus archive metadata, and
// archived sessions come one page at a time with a stable cursor, access checks, and server-side search.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { SessionListProjection, SessionArchivePage } from "../src/server/app.ts";
import { SessionActivityDoc, SessionsDoc, type SessionMeta } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const BASELINE = 1_800_000_000_000;

let app: App;
let server: Server;
let base = "";

type Seeded = Partial<SessionMeta> & { id: number; updatedAt: number };

/** Replace the session catalogue in one commit, as a restart with all these sessions would have stored it. */
async function seed(entries: Seeded[]): Promise<void> {
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        doc.items = {};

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
        () => Object.keys(app.sessionCatalogue()).length === entries.length,
        "the seeded catalogue",
    );
}

const call = async (token: string, path: string) => {
    const response = await fetch(`${base}/api/${path}`, {
        headers: { authorization: `Bearer ${token}`, "x-pocket": "1" },
    });

    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
};

const archivePage = async (token: string, query = "") => {
    const result = await call(token, `sessions?archived=1${query === "" ? "" : `&${query}`}`);

    return { status: result.status, page: result.body as unknown as SessionArchivePage };
};

before(async () => {
    app = await openApp(scriptedModel());
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app?.close();
    cleanUp();
});

test("1,000 archived and 10 active: sessions and hello carry 10 rows and archive count 1,000", async () => {
    const active = Array.from({ length: 10 }, (_, index) => ({
        id: 10_001 + index,
        title: `Active ${index}`,
        updatedAt: BASELINE + index,
    }));
    const archived = Array.from({ length: 1000 }, (_, index) => ({
        id: 20_001 + index,
        title: `Archived ${index}`,
        archived: true,
        updatedAt: BASELINE - index,
    }));

    await seed([...active, ...archived]);
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);

    try {
        const list = tab.last("sessions") as unknown as SessionListProjection;
        const hello = tab.last("hello") as unknown as SessionListProjection & {
            connection: string;
        };

        assert.equal(list.sessions.length, 10);
        assert.equal(list.archived.count, 1000);
        assert.equal(list.archived.newestAt, BASELINE);
        assert.ok(list.sessions.every((session) => session.archived !== true));
        assert.ok(list.sessions.every((session) => session.id < 20_000));
        assert.equal(hello.sessions.length, 10);
        assert.deepEqual(hello.archived, list.archived);
        assert.equal(app.sessions().length, 1010, "the catalogue stays full for internal callers");
        assert.ok(
            Buffer.byteLength(JSON.stringify(list)) < 50 * 1024,
            "the initial active payload stays small",
        );
    } finally {
        app.detach(tab.client);
    }
});

test("archive pages carry 50 rows by default, a cursor, and no session repeats across pages", async () => {
    await seed(
        Array.from({ length: 1000 }, (_, index) => ({
            id: 20_001 + index,
            title: `Archived ${index}`,
            archived: true,
            updatedAt: BASELINE + index,
        })),
    );

    const first = await archivePage(app.config.ownerToken);
    const second = await archivePage(
        app.config.ownerToken,
        `before=${encodeURIComponent(first.page.next!)}`,
    );

    assert.equal(first.status, 200);
    assert.equal(first.page.sessions.length, 50);
    assert.equal(first.page.total, 1000);
    assert.equal(first.page.newestAt, BASELINE + 999);
    assert.equal(typeof first.page.next, "string");
    assert.equal(second.page.sessions.length, 50);
    assert.ok(
        second.page.sessions[0]!.updatedAt < first.page.sessions.at(-1)!.updatedAt,
        "the second page starts after the first",
    );
    assert.equal(
        first.page.sessions.some((each) =>
            second.page.sessions.some((other) => other.id === each.id),
        ),
        false,
        "no row repeats across pages",
    );

    const seen = new Set<number>();
    let expected = 1000;
    let query = "";

    while (expected > 0) {
        const { page } = await archivePage(app.config.ownerToken, query);

        assert.ok(page.sessions.length <= 50);
        expected -= page.sessions.length;

        for (const session of page.sessions) {
            assert.equal(seen.has(session.id), false, `session ${session.id} repeats`);
            seen.add(session.id);
        }

        if (page.next === null) {
            break;
        }

        query = `before=${encodeURIComponent(page.next)}`;
    }

    assert.equal(seen.size, 1000, "all 1,000 archived sessions were paged once each");
});

test("cursor ties, limit bounds, bad cursors, and empty archives", async () => {
    await seed([
        { id: 30_001, archived: true, updatedAt: BASELINE + 3 },
        { id: 30_002, archived: true, updatedAt: BASELINE + 2 },
        { id: 30_003, archived: true, updatedAt: BASELINE + 2 },
        { id: 30_004, archived: true, updatedAt: BASELINE + 2 },
        { id: 30_005, archived: true, updatedAt: BASELINE + 1 },
    ]);

    const limits = await archivePage(app.config.ownerToken, "limit=2");
    const next = await archivePage(
        app.config.ownerToken,
        `limit=2&before=${encodeURIComponent(limits.page.next!)}`,
    );
    const last = await archivePage(
        app.config.ownerToken,
        `limit=2&before=${encodeURIComponent(next.page.next!)}`,
    );

    assert.deepEqual(
        limits.page.sessions.map((session) => session.id),
        [30_001, 30_002],
        "same time sorts by id ascending",
    );
    assert.deepEqual(
        next.page.sessions.map((session) => session.id),
        [30_003, 30_004],
    );
    assert.deepEqual(
        last.page.sessions.map((session) => session.id),
        [30_005],
    );
    assert.equal(last.page.next, null);
    assert.equal(
        new Set(
            [...limits.page.sessions, ...next.page.sessions, ...last.page.sessions].map(
                (session) => session.id,
            ),
        ).size,
        5,
    );

    const bounded = await archivePage(app.config.ownerToken, "limit=1000");

    assert.equal(bounded.page.sessions.length, 5, "the bound clamps, not fails");
    assert.equal((await call(app.config.ownerToken, "sessions?archived=1&limit=0")).status, 400);
    assert.equal((await call(app.config.ownerToken, "sessions?archived=1&limit=nan")).status, 400);
    assert.equal(
        (await call(app.config.ownerToken, "sessions?archived=1&before=not-a-cursor")).status,
        400,
    );

    await seed([
        { id: 31_001, updatedAt: BASELINE },
        { id: 31_002, updatedAt: BASELINE + 1 },
    ]);
    const empty = await archivePage(app.config.ownerToken);
    const tab = fakeTab(undefined, owner(app));

    await app.attach(tab.client);

    try {
        const list = tab.last("sessions") as unknown as SessionListProjection;

        assert.deepEqual(empty.page, { sessions: [], next: null, total: 0, newestAt: null });
        assert.deepEqual(list.archived, { count: 0, newestAt: null });
        assert.equal(list.sessions.length, 2);
    } finally {
        app.detach(tab.client);
    }
});

test("a scoped person sees only their sessions in the active list and archive pages", async () => {
    await seed([
        { id: 40_001, title: "Mine active", updatedAt: BASELINE + 4 },
        { id: 40_002, title: "Other active", updatedAt: BASELINE + 3 },
        { id: 40_003, title: "Mine archived", archived: true, updatedAt: BASELINE + 2 },
        { id: 40_004, title: "Other archived", archived: true, updatedAt: BASELINE + 1 },
    ]);
    const added = app.config.addUser("Sam", "guest", ["40001", "40003"]);
    const tab = fakeTab(undefined, added.user);

    try {
        await app.attach(tab.client);
        const list = tab.last("sessions") as unknown as SessionListProjection;

        assert.deepEqual(
            list.sessions.map((session) => session.id),
            [40_001],
        );
        assert.deepEqual(list.archived, { count: 1, newestAt: BASELINE + 2 });

        const page = await archivePage(added.token, "limit=50&q=mine");

        assert.deepEqual(
            page.page.sessions.map((session) => session.id),
            [40_003],
        );
        assert.equal(page.page.total, 1);
        assert.equal(page.page.next, null);
        assert.equal((await call(added.token, "sessions/40004")).status, 404);
        assert.equal((await call(added.token, "sessions/40003")).status, 200);
        const full = (await call(added.token, "sessions")).body as unknown as { id: number }[];

        assert.deepEqual(full.map((session) => session.id).sort(), [40_001, 40_003]);
    } finally {
        app.detach(tab.client);
        app.config.removeUser(added.user.id);
    }
});

test("archive search matches title, folder, and model on the server", async () => {
    const real = await newSession(app);

    await app.commands.configure(real, owner(app), {
        model: { provider: "faux", modelId: "faux-2" },
        thinkingLevel: "off",
    });
    await app.commands.updateSession(real, owner(app), {
        title: "Model experiment",
        archived: true,
    });
    await seed([
        {
            id: 50_001,
            title: "Deploy pipeline",
            cwd: join(work, "alpha"),
            archived: true,
            updatedAt: BASELINE + 3,
        },
        {
            id: 50_002,
            title: "Bug hunt",
            cwd: join(work, "beta"),
            archived: true,
            updatedAt: BASELINE + 2,
        },
        ...Object.entries(app.sessionCatalogue())
            .filter(([id]) => Number(id) === Number(real))
            .map(([id, meta]) => ({
                id: Number(id),
                ...meta,
                archived: true,
                updatedAt: BASELINE + 1,
            })),
    ]);

    const byTitle = await archivePage(app.config.ownerToken, "q=deploy");
    const byFolder = await archivePage(app.config.ownerToken, "q=Beta");
    const byModel = await archivePage(app.config.ownerToken, "q=faux-2");
    const none = await archivePage(app.config.ownerToken, "q=not-here");

    assert.deepEqual(
        byTitle.page.sessions.map((session) => session.id),
        [50_001],
    );
    assert.equal(byTitle.page.total, 1);
    assert.equal(byTitle.page.newestAt, BASELINE + 3);
    assert.deepEqual(
        byFolder.page.sessions.map((session) => session.id),
        [50_002],
    );
    assert.deepEqual(
        byModel.page.sessions.map((session) => session.id),
        [Number(real)],
    );
    assert.equal(none.page.total, 0);
    assert.deepEqual(none.page.sessions, []);
    assert.equal(none.page.newestAt, null);
});

test("archived search and ordering use effective activity, and active rows tie-break by id", async () => {
    const oldArchived = await newSession(app);
    const newArchived = await newSession(app);
    const activeA = await newSession(app);
    const activeB = await newSession(app);

    await seed([
        { id: Number(oldArchived), archived: true, updatedAt: BASELINE + 1000 },
        { id: Number(newArchived), archived: true, updatedAt: BASELINE + 2000 },
        { id: Number(activeA), updatedAt: BASELINE + 500 },
        { id: Number(activeB), updatedAt: BASELINE + 500 },
    ]);
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionActivityDoc, oldArchived)).at = BASELINE + 3000;
        (await tx.doc(SessionActivityDoc, activeA)).at = BASELINE + 4000;
    }, context);

    const page = await archivePage(app.config.ownerToken);
    const tab = fakeTab(undefined, owner(app));

    assert.deepEqual(
        page.page.sessions.map((session) => session.id),
        [Number(oldArchived), Number(newArchived)],
    );
    assert.equal(page.page.sessions[0]!.updatedAt, BASELINE + 3000);
    assert.equal(page.page.newestAt, BASELINE + 3000);

    await app.attach(tab.client);

    try {
        const list = tab.last("sessions") as unknown as SessionListProjection;

        assert.deepEqual(
            list.sessions.map((session) => session.id),
            [Number(activeA), Number(activeB)],
        );
        assert.equal(list.sessions[0]!.id, Number(activeA));
        assert.equal(list.sessions[0]!.updatedAt, BASELINE + 4000);
        assert.deepEqual(list.archived, { count: 2, newestAt: BASELINE + 3000 });
    } finally {
        app.detach(tab.client);
    }
});

test("a one-session fetch returns the same row shape and respects access", async () => {
    await seed([{ id: 70_001, title: "Archived one", archived: true, updatedAt: BASELINE + 1 }]);

    const found = await call(app.config.ownerToken, "sessions/70001");

    assert.equal(found.status, 200);
    assert.equal(found.body.id, 70_001);
    assert.equal(found.body.title, "Archived one");
    assert.equal(found.body.cwd, work);
    assert.equal(found.body.archived, true);
    assert.equal(found.body.updatedAt, BASELINE + 1);
    assert.equal((await call(app.config.ownerToken, "sessions/999999")).status, 404);
});
