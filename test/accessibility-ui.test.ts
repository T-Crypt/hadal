// Accessibility in a real browser where this machine has Chromium: the app's own markup and every built-in palette
// are checked with axe-core's WCAG A/AA rules. Palettes are applied through theme.js, as Appearance does.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { APP_ROOT } from "../src/server/config.ts";
import { createHandler } from "../src/server/http.ts";
import { THEMES } from "../web/themes.js";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;

type AxeNode = {
    target: string[];
    html: string;
    failureSummary: string;
};

type AxeViolation = {
    id: string;
    impact: string | null;
    help: string;
    nodes: AxeNode[];
};

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let session: ConversationId;

/** A palette's `foreground` as the computed `color` of `body` prints it. */
function rgbOf(hex: string): string {
    const digits = hex
        .replace("#", "")
        .replace(/^(.)(.)(.)$/, "$1$1$2$2$3$3")
        .match(/../g)!;

    return `rgb(${digits.map((part) => parseInt(part, 16)).join(", ")})`;
}

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string) =>
    until(async () => (await inPage<boolean>(script)) === true, what, 30_000);

before(async () => {
    if (chromium === undefined) {
        return;
    }

    const axe = readFileSync(join(APP_ROOT, "node_modules", "axe-core", "axe.min.js"), "utf8");

    app = await openApp(scriptedModel());
    session = await newSession(app);
    await say(app, session, "Hello from the accessibility check");
    const handler = createHandler({
        app,
        listen: { host: "127.0.0.1", port: 0 },
        restart: () => {},
    });

    server = createServer((request, response) => {
        if (request.url === "/axe.js") {
            response.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
            response.end(axe);

            return;
        }

        void handler(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "accessibility-ui-")),
        load: async () => undefined,
        save: () => {},
    });
    page = await browsers.open(1);
    await page.setViewport(VIEWPORTS.desktop);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
        "signed in",
    );
    await page.navigate(`${base}/s/${Number(session)}`);
    await see(
        `return JSON.stringify(document.querySelector(".composer textarea") !== null && document.body.innerText.includes("Hello from the accessibility check"))`,
        "the session open",
    );
    await page.evaluate(`
        const { setPrefs } = await import("/theme.js");
        setPrefs({ motion: "reduced" });
        if (!window.axe) {
            await new Promise((resolve, reject) => {
                const script = document.createElement("script");
                script.src = "/axe.js";
                script.onload = resolve;
                script.onerror = () => reject(new Error("axe-core did not load"));
                document.head.append(script);
            });
        }
        return "true";
    `);
});

after(async () => {
    await browsers?.closeAll({ final: true });
    server?.closeAllConnections();
    server?.close();
    await app?.close();
    cleanUp();
});

test("axe finds no serious WCAG A/AA violations in any built-in palette", real, async (t) => {
    for (const id of Object.keys(THEMES)) {
        await t.test(id, async () => {
            const foreground = THEMES[id]!.colors.foreground;

            assert.ok(foreground, `${id} has a foreground`);
            const expected = rgbOf(foreground);
            const result = await inPage<{
                colors: string;
                mode: string;
                violations: AxeViolation[];
            }>(`
                    const { setPrefs } = await import("/theme.js");
                    setPrefs({ theme: ${JSON.stringify(id)} });
                    const expected = ${JSON.stringify(expected)};
                    const started = performance.now();
                    while (
                        getComputedStyle(document.body).color !== expected &&
                        performance.now() - started < 5000
                    ) {
                        await new Promise((resolve) => requestAnimationFrame(resolve));
                    }
                    await document.fonts.ready;
                    await Promise.all(
                        document
                            .getAnimations()
                            .filter(
                                (animation) =>
                                    animation.effect?.getComputedTiming().endTime !== Infinity,
                            )
                            .map((animation) => animation.finished.catch(() => {})),
                    );
                    await new Promise((resolve) =>
                        requestAnimationFrame(() => requestAnimationFrame(resolve)),
                    );
                    const result = await axe.run(document, {
                        runOnly: {
                            type: "tag",
                            values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"],
                        },
                        resultTypes: ["violations"],
                    });

                    return JSON.stringify({
                        colors: document.documentElement.dataset.colors ?? "",
                        mode: document.documentElement.dataset.mode ?? "",
                        violations: result.violations.map((violation) => ({
                            id: violation.id,
                            impact: violation.impact,
                            help: violation.help,
                            nodes: violation.nodes.map((node) => ({
                                target: node.target,
                                html: node.html,
                                failureSummary: node.failureSummary ?? "",
                            })),
                        })),
                    });
                `);

            assert.equal(result.colors, id, `${id} is applied`);

            const severe = result.violations.filter(
                (violation) => violation.impact === "critical" || violation.impact === "serious",
            );

            assert.equal(
                severe.length,
                0,
                `${id} (${result.mode}): ${JSON.stringify(severe, null, 2)}`,
            );
        });
    }
});
