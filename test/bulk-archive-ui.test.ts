// Sessions at scale, Phase 4 in a real browser: the bulk archive dialog counts matching sessions with a dry run, runs
// when confirmed, reports the result, and leaves the active list and archive count updated.
import { type App, cleanUp, context, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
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
const DAY = 24 * 60 * 60 * 1000;
const OLD = 51;
const RECENT_ID = 600_999;
let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const untilInPage = (script: string, what: string, timeoutMs = 30_000) =>
    until(
        async () => await inPage<boolean>(`return JSON.stringify(Boolean(${script}));`),
        what,
        timeoutMs,
    );

before(async () => {
    if (chromium === undefined) {
        return;
    }

    const folder = join(root, "bulk-ui");
    const now = Date.now();

    mkdirSync(folder, { recursive: true });
    app = await openApp(scriptedModel());
    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(SessionsDoc);

        for (let index = 0; index < OLD; index++) {
            const at = now - 40 * DAY - index * 1000;

            doc.items[String(600_001 + index)] = {
                title: `Bulk UI ${index}`,
                cwd: folder,
                createdAt: at,
                updatedAt: at,
            };
        }

        doc.items[String(RECENT_ID)] = {
            title: "Recent bulk UI",
            cwd: folder,
            createdAt: now - DAY,
            updatedAt: now - DAY,
        };
    }, context);
    await until(
        () => app.sessionCatalogue()[String(RECENT_ID)] !== undefined,
        "the seeded sessions",
    );

    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "bulk-archive-ui-")),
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
                return JSON.stringify(store.state.sessionsLoaded && store.state.sessions.length === ${OLD + 1});
            `),
        "the seeded active sessions",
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
    "the bulk archive dialog counts matches, runs on confirm, and reports the result",
    real,
    async () => {
        await inPage(`
            document.querySelector('[data-part="bulk-archive"]').click();
            return "null";
        `);
        await untilInPage(
            `document.querySelector('[data-sheet="bulk-archive"]')`,
            "the bulk archive sheet",
        );
        await untilInPage(
            `document.querySelector('[data-part="bulk-preview"]')?.textContent.includes("${OLD} sessions match.")`,
            "the dry-run count",
        );

        const preview = await inPage<string>(`
            return JSON.stringify(
                document.querySelector('[data-part="bulk-preview"]').textContent.replace(/\\s+/g, " ").trim(),
            );
        `);

        assert.match(preview, new RegExp(`^${OLD} sessions match\\.`));
        assert.match(preview, new RegExp(`${OLD} sessions will be archived\\.`));
        await untilInPage(
            `document.querySelector('[data-part="bulk-confirm"]')?.textContent.includes("Archive ${OLD} sessions") &&
                !document.querySelector('[data-part="bulk-confirm"]').disabled`,
            "the confirm button",
        );
        await inPage(`
            document.querySelector('[data-part="bulk-confirm"]').click();
            return "null";
        `);
        await untilInPage(
            `document.querySelector('[data-part="bulk-result"]')?.textContent.includes("Archived ${OLD} sessions in 2 batches.")`,
            "the bulk archive result",
        );

        const result = await inPage<string>(`
            return JSON.stringify(
                document.querySelector('[data-part="bulk-result"]').textContent.replace(/\\s+/g, " ").trim(),
            );
        `);

        assert.match(result, new RegExp(`Archived ${OLD} sessions in 2 batches\\.`));
        assert.match(result, /Nothing was deleted/);
        await until(
            async () =>
                await inPage<boolean>(`
                    const { store } = await import("/store.js");
                    return JSON.stringify(
                        store.state.sessions.length === 1 &&
                            store.state.sessions[0].id === ${RECENT_ID} &&
                            store.state.archive.total === ${OLD} &&
                            store.state.archive.rows.length === 50
                    );
                `),
            "the active list and archive count after bulk archive",
        );

        // Existing unarchive brings one row back to the active list and updates the archive count.
        await inPage(`
            const { setArchived } = await import("/sessions.js");
            await setArchived([600001], false, { undo: false });
            return "null";
        `);
        await until(
            async () =>
                await inPage<boolean>(`
                    const { store } = await import("/store.js");
                    return JSON.stringify(
                        store.state.sessions.some((session) => session.id === 600001) &&
                            store.state.archive.total === ${OLD - 1}
                    );
                `),
            "the unarchived row in the active list",
        );
    },
);
