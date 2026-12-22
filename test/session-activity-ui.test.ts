// The browser moves one session row when the server reports its activity, without the whole list.
import { type App, cleanUp, newSession, openApp, root, scriptedModel, until } from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { SessionActivityDoc } from "../src/server/docs.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let first: ConversationId;
let second: ConversationId;
let third: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

before(async () => {
    if (chromium === undefined) {
        return;
    }

    app = await openApp(scriptedModel());
    first = await newSession(app);
    await pause(5);
    second = await newSession(app);
    await pause(5);
    third = await newSession(app);
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "session-activity-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await until(
        async () =>
            await inPage<boolean>(
                `const { store } = await import("/store.js"); return JSON.stringify(store.state.sessionsLoaded && store.state.sessions.length >= 3);`,
            ),
        "the session list",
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

test("a session-touched event updates only that session and moves it up", real, async () => {
    const beforeOrder = await inPage<number[]>(
        `const { store, workspaceOrder } = await import("/store.js");
        globalThis.prevSessions = store.state.sessions;
        return JSON.stringify(workspaceOrder().map((session) => session.id));`,
    );

    assert.deepEqual(beforeOrder.slice(0, 3), [Number(third), Number(second), Number(first)]);
    const at = Date.now() + 100_000;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionActivityDoc, first)).at = at;
    }, BACKGROUND_CONTEXT);
    await until(
        async () =>
            await inPage<boolean>(
                `const { store } = await import("/store.js");
                const session = store.state.sessions.find((each) => each.id === ${Number(first)});
                return JSON.stringify(session?.updatedAt === ${at});`,
            ),
        "the touched row",
    );
    const result = await inPage<{
        changed: number[];
        othersKept: boolean;
        touchedAt: number;
        order: number[];
    }>(
        `const { store, workspaceOrder } = await import("/store.js");
        const prev = globalThis.prevSessions;
        const now = store.state.sessions;
        const index = now.findIndex((each) => each.id === ${Number(first)});
        return JSON.stringify({
            changed: now.filter((each, at) => each !== prev[at]).map((each) => each.id),
            othersKept: now.every((each, at) => at === index || prev.includes(each)),
            touchedAt: now[index].updatedAt,
            order: workspaceOrder().map((each) => each.id),
        });`,
    );

    assert.deepEqual(result.changed, [Number(first)], "only the touched session changed");
    assert.equal(result.othersKept, true, "other rows keep their identity");
    assert.equal(result.touchedAt, at);
    assert.equal(result.order[0], Number(first), "the touched session moved to the top");
});
