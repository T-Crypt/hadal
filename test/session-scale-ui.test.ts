// Sessions at scale, Phase 1 in a real browser: the active list wires only active rows, the Archived tab pages on
// demand from the server, unarchiving moves a row back, an archived URL resolves its row, and archive pages are kept
// out of IndexedDB until a session is opened.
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
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { SessionsDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };
const BASELINE = Date.now() - 500_000;
const BULK = 60;

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let active: ConversationId;
let target: ConversationId;
let urlTarget: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const click = (selector: string) =>
    until(
        async () =>
            await inPage<boolean>(
                `const each = document.querySelector(${JSON.stringify(selector)});
                if (each === null) return JSON.stringify(false);
                each.click();
                return JSON.stringify(true);`,
            ),
        selector,
    );

const search = async (text: string) => {
    await inPage(`
        const input = document.querySelector(".sidebar .search input");
        input.value = ${JSON.stringify(text)};
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return "null";
    `);
};

const archiveState = () =>
    inPage<{
        rows: number[];
        cursor: string | null;
        total: number;
        loading: boolean;
        query: string;
    }>(
        `
        const { store } = await import("/store.js");
        const { archive } = store.state;

        return JSON.stringify({
            rows: archive.rows.map((row) => row.id),
            cursor: archive.cursor,
            total: archive.total,
            loading: archive.loading,
            query: archive.query,
        });
    `,
    );

const cachedIds = () =>
    inPage<number[]>(
        `return JSON.stringify((await (await import("/session-cache.js")).list()).map((info) => info.id));`,
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    const targetDir = join(root, "target-folder");
    const urlDir = join(root, "url-folder");

    mkdirSync(targetDir);
    mkdirSync(urlDir);
    active = await newSession(app, work);
    await app.commands.updateSession(active, owner(app), { title: "Active one" });
    target = await newSession(app, targetDir);
    await say(app, target, "target message");
    await app.commands.updateSession(target, owner(app), { title: "Archived target" });
    await app.commands.updateSession(target, owner(app), { archived: true });
    urlTarget = await newSession(app, urlDir);
    await say(app, urlTarget, "url archived message");
    await app.commands.updateSession(urlTarget, owner(app), { title: "Archived by URL" });
    await app.commands.updateSession(urlTarget, owner(app), { archived: true });

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        for (let index = 0; index < BULK; index++) {
            const at = BASELINE - index * 1000;

            doc.items[String(80_001 + index)] = {
                title: `Bulk archived ${index}`,
                cwd: join(work, "bulk-folder"),
                createdAt: at,
                updatedAt: at,
                archived: true,
            };
        }
    }, context);

    // Wait for the commit observer to apply the bulk entries to the app's catalogue.
    await until(() => app.sessionCatalogue()["80060"] !== undefined, "the bulk archived sessions");

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "session-scale-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            await inPage<boolean>(`
                const { store } = await import("/store.js");
                return JSON.stringify(store.state.sessionsLoaded && store.state.sessions.length === 1);
            `),
        "the active session list",
        20_000,
    );
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test(
    "archive pages load 50 at a time from the server and never write to IndexedDB",
    real,
    async () => {
        const before = await inPage<{ ids: number[]; archived: boolean }>(`
        const { store } = await import("/store.js");
        return JSON.stringify({
            ids: store.state.sessions.map((session) => session.id),
            archived: store.state.archive.rows.length > 0,
        });
    `);

        assert.deepEqual(before.ids, [Number(active)]);
        assert.equal(before.archived, false);
        assert.deepEqual(await cachedIds(), []);

        await click('.sidebar .session-tabs [data-tab="archived"]');
        await until(
            async () => (await archiveState()).rows.length === 50,
            "the first archive page",
        );

        const first = await archiveState();

        assert.equal(first.total, BULK + 2);
        assert.equal(typeof first.cursor, "string");
        assert.equal(first.rows.includes(Number(target)), true);
        assert.deepEqual(
            await cachedIds(),
            [],
            "loading archive page 1 kept nothing on the device",
        );

        // Scroll the list to its end: the sentinel loads page 2, without repeating a row.
        await until(
            async () =>
                (await inPage<number>(
                    `return JSON.stringify(document.querySelectorAll(".sidebar .session-items .session-row").length);`,
                )) >= 45,
            "the drawn archive rows",
        );
        await inPage(`
        const box = document.querySelector(".sidebar .session-items");
        box.scrollTop = box.scrollHeight;
        return "null";
    `);
        await until(
            async () => (await archiveState()).rows.length === BULK + 2,
            "the second archive page",
        );

        const second = await archiveState();

        assert.equal(second.cursor, null);
        assert.equal(new Set(second.rows).size, BULK + 2);
        assert.deepEqual(
            await cachedIds(),
            [],
            "loading archive page 2 kept nothing on the device",
        );
    },
);

test("archive search resets to page 1 and asks the server for older matches", real, async () => {
    await search("Bulk archived 59");
    await until(async () => {
        const state = await archiveState();

        return state.query === "bulk archived 59" && state.rows.length === 1;
    }, "the server search result");

    const found = await archiveState();

    assert.deepEqual(found.rows, [80_060]);
    assert.equal(found.total, 1);
    assert.equal(found.cursor, null);

    await search("Url");
    await until(async () => {
        const state = await archiveState();

        return state.query === "url" && state.rows.length === 1;
    }, "a folder match");
    assert.deepEqual((await archiveState()).rows, [Number(urlTarget)]);

    await search("");
    await until(
        async () => (await archiveState()).rows.length === 50,
        "the archive's page 1 again",
    );
    assert.equal((await archiveState()).total, BULK + 2);
});

test(
    "unarchiving moves the row out of the archive page and into the active list",
    real,
    async () => {
        const state = await archiveState();

        assert.equal(state.rows.includes(Number(target)), true);

        await inPage(`
        const { setArchived } = await import("/sessions.js");
        await setArchived([${Number(target)}], false, { undo: false });
        return "null";
    `);
        await until(async () => {
            const { rows, total } = await archiveState();
            const inActive = await inPage<boolean>(
                `const { store } = await import("/store.js");
                return JSON.stringify(store.state.sessions.some((session) => session.id === ${Number(target)}));`,
            );

            return !rows.includes(Number(target)) && total === BULK + 1 && inActive;
        }, "the unarchived row in the active list");

        await click('.sidebar .session-tabs [data-tab="recent"]');
        await until(
            async () =>
                await inPage<boolean>(
                    `return JSON.stringify(document.querySelector('.sidebar .session-row[data-id="${Number(target)}"]') !== null);`,
                ),
            "the unarchived row",
        );
    },
);

test(
    "opening an archived session by URL resolves its title and folder, then keeps only that view",
    real,
    async () => {
        await page.navigate(`${base}/s/${Number(urlTarget)}`);
        await until(
            async () =>
                await inPage<boolean>(`
                const { sessionById, store } = await import("/store.js");
                const row = sessionById(${Number(urlTarget)});
                return JSON.stringify(store.state.view.conversation?.id === ${Number(urlTarget)} &&
                    row?.title === "Archived by URL" && row?.cwd === ${JSON.stringify(join(root, "url-folder"))} &&
                    !store.state.sessions.some((session) => session.id === ${Number(urlTarget)}));
            `),
            "the archived URL row and view",
            20_000,
        );

        const resolved = await inPage<{ title: string; folder: string; row: boolean }>(`
        const { sessionById } = await import("/store.js");
        const row = sessionById(${Number(urlTarget)});
        return JSON.stringify({
            title: document.title,
            folder: document.querySelector(".topbar [data-part='topbar-sub']")?.textContent ?? "",
            row: row?.title === "Archived by URL" && row?.cwd === ${JSON.stringify(join(root, "url-folder"))},
        });
    `);

        assert.match(resolved.title, /Archived by URL/);
        assert.match(resolved.folder, /url-folder/);
        assert.equal(resolved.row, true);

        // Leaving it saves its view on the device: the only row the browser keeps, none of the archive pages' other rows.
        await inPage(`
        const { navigate } = await import("/store.js");
        navigate(${Number(active)});
        return "null";
    `);
        await until(
            async () => (await cachedIds()).includes(Number(urlTarget)),
            "the opened view kept",
        );
        const ids = await cachedIds();

        assert.deepEqual(ids, [Number(urlTarget)]);
    },
);
