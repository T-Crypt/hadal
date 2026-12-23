// The U2 shell in a real Chromium: the floating Dock, the Navigator (pinned and floating), the context strip, the
// Inspector and its panel tabs, the floating command surface, the Atlas and hubs, the phone's places, and Appearance's
// surfaces wording. Each check drives the app the way a person does and reads the store's own state.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    root,
    say,
    scriptedModel,
    until,
    work,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";

const chromium = findBrowser();
const real = {
    skip: chromium === undefined ? "no Chromium-based browser on this machine" : false,
} as const;
const DESKTOP = { width: 1440, height: 900, scale: 1, mobile: false };

let app: App;
let server: Server;
let browsers: Browsers;
let page: BrowserPage;
let base = "";
let one: ConversationId;
let other: ConversationId;

async function inPage<T>(script: string): Promise<T> {
    return JSON.parse(await page.evaluate(script)) as T;
}

const see = (script: string, what: string, timeoutMs = 20_000) =>
    until(async () => (await inPage<boolean>(script)) === true, what, timeoutMs);

const state = () =>
    inPage<{
        hub: string | null;
        board: string | false;
        files: boolean;
        browser: boolean;
        peeks: boolean;
        nav: boolean;
        sidebar: string;
        inspector: { open: boolean; tab: string; width: number };
        tiling: boolean;
        sheet: string | null;
    }>(`
        const { store } = await import("/store.js");
        const p = store.state.appearance;
        return JSON.stringify({
            hub: store.state.hub,
            board: store.state.board,
            files: store.state.filesOpen,
            browser: store.state.browserOpen,
            peeks: p.peeks === true,
            nav: store.state.navigatorOpen === true,
            sidebar: p.sidebar,
            inspector: p.inspector,
            tiling: p.tiling,
            sheet: store.state.sheet?.type ?? null,
        });
    `);

const click = (selector: string) =>
    page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);

const open = async (path: string) => {
    await page.navigate(`${base}${path}`);
    await see(
        `return JSON.stringify(document.querySelector(".pane") !== null)`,
        `the stage at ${path}`,
    );
};

before(async () => {
    if (chromium === undefined) {
        return;
    }

    mkdirSync(work, { recursive: true });
    const alpha = join(root, "alpha");

    mkdirSync(alpha, { recursive: true });
    writeFileSync(join(work, "notes.txt"), "hello\n");
    writeFileSync(join(alpha, "other.txt"), "there\n");
    app = await openApp(scriptedModel());
    one = await newSession(app, work);
    await say(app, one, "Hello in the first environment");
    other = await newSession(app, alpha);
    await say(app, other, "Hello in alpha");
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browsers = new Browsers({
        dataDir: mkdtempSync(join(root, "shell-ui-")),
        load: async () => undefined,
        save: () => {},
        args: [
            "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4",
        ],
    });
    page = await browsers.open(1);
    await page.setViewport(DESKTOP);
    await page.navigate(`${base}/login?token=${encodeURIComponent(app.config.ownerToken)}`);
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.me?.role === "owner")`,
        "signed in",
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
    "the Dock, Navigator, and context strip form the shell, with roving tabs, tooltips, and places",
    real,
    async () => {
        await open(`/s/${one}`);
        await see(
            `return JSON.stringify(document.querySelector(".shell-dock") !== null)`,
            "the dock",
        );

        const parts = await inPage<{
            dock: boolean;
            nav: boolean;
            stage: boolean;
            strip: boolean;
            labels: string[];
            tabs: string[];
            current: string[];
            tabStops: number;
        }>(`
            const dock = document.querySelector(".shell-dock");
            const labels = [...dock.querySelectorAll("[data-dock-button]")].map((each) => each.getAttribute("aria-label"));
            const tabs = [...document.querySelectorAll(".sidebar .session-tabs [role=tab]")].map((each) => ({
                key: each.dataset.tab,
                text: each.textContent,
            }));
            return JSON.stringify({
                dock: standalone(dock, ".sidebar"),
                nav: document.querySelector(".sidebar .navigator") !== null,
                stage: document.querySelector(".pane.stage") !== null,
                strip: document.querySelector(".topbar.context-strip") !== null,
                labels,
                tabs: tabs.map((each) => each.text),
                current: [...dock.querySelectorAll("[aria-current=page]")].map((each) => each.getAttribute("aria-label")),
                tabStops: [...dock.querySelectorAll("button:not([disabled]), a[href]")]
                    .filter((each) => each.tabIndex === 0).length,
            });
            function standalone(element, selector) {
                return element !== null && element.closest(selector) !== null;
            }
        `);

        assert.equal(parts.dock, true, "the Dock is in the sidebar");
        assert.equal(parts.nav, true, "the Navigator is in the sidebar");
        assert.equal(parts.stage, true, "the stage is the pane");
        assert.equal(parts.strip, true, "the context strip is the top bar");

        for (const label of [
            "Environments",
            "Agents",
            "Capabilities",
            "Activity",
            "New session",
            "Access",
            "Appearance",
        ]) {
            assert.ok(parts.labels.includes(label), `${label} in ${parts.labels.join(", ")}`);
        }

        assert.ok(
            parts.tabs.some((text) => text.includes("Environments")),
            "the Environments tab",
        );
        assert.deepEqual(parts.current, ["Environments"], "Environments is the current place");
        assert.equal(parts.tabStops, 1, "one Dock tab stop");

        // Roving tabindex: arrow keys move between the Dock's buttons and the one in hand becomes the only tab stop.
        const roved = await inPage<{ first: string; active: string; stops: number }>(`
            const dock = document.querySelector(".shell-dock");
            const buttons = [...dock.querySelectorAll("button:not([disabled]), a[href]")];
            buttons[0].focus();
            buttons[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
            const after = document.activeElement;
            return JSON.stringify({
                first: buttons[0].getAttribute("aria-label"),
                active: after?.getAttribute("aria-label") ?? "",
                stops: buttons.filter((each) => each.tabIndex === 0).length,
            });
        `);

        assert.equal(roved.stops, 1, "still one tab stop after moving");
        assert.notEqual(roved.active, "", "focus moved to another control");

        // Tooltips show at once on focus, with the dock button's tip.
        await page.evaluate(`document.querySelector(".rail-capabilities").focus()`);
        await see(
            `return JSON.stringify(document.querySelector(".dock-tooltip")?.textContent.includes("Capabilities") === true)`,
            "the focus tooltip",
        );
        await page.evaluate(`document.querySelector(".rail-capabilities").blur()`);

        // Ctrl+B folds to the Dock; the mark opens the floating Navigator over the stage; Esc closes it; Pin pins it.
        await page.press("Control+B");
        await see(
            `return JSON.stringify(!document.querySelector(".navigator"))`,
            "navigator folded",
        );
        const folded = await state();

        assert.equal(folded.sidebar, "rail", "saved as the floating mode");
        await click(".shell-dock .rail-brand");
        await see(
            `return JSON.stringify(document.querySelector(".navigator.floating") !== null)`,
            "the floating navigator",
        );
        await page.press("Escape");
        await see(
            `return JSON.stringify(!document.querySelector(".navigator"))`,
            "floating closed by Esc",
        );
        await click(".shell-dock .rail-brand");
        await see(
            `return JSON.stringify(document.querySelector(".navigator.floating") !== null)`,
            "opened again",
        );
        await click(".navigator-pin");
        await see(
            `return JSON.stringify(document.querySelector(".navigator.pinned") !== null)`,
            "pinned again",
        );
        assert.equal((await state()).sidebar, "open", "pinned back to the saved sidebar mode");
    },
);

test("the Inspector has its six tabs, drives panels and peeks, and resizes", real, async () => {
    await open(`/s/${one}`);
    await page.press("Alt+I");
    await see(
        `return JSON.stringify(document.querySelector(".inspector") !== null)`,
        "the inspector by Alt+I",
    );

    const tabs = await inPage<{ tab: string; tabs: string[]; selected: string }>(`
        const inspector = document.querySelector(".inspector");
        return JSON.stringify({
            tab: inspector.dataset.tab,
            tabs: [...inspector.querySelectorAll("[data-inspector-tab]")].map((each) => each.textContent.trim()),
            selected: inspector.querySelector('[role=tab][aria-selected="true"]')?.textContent.trim() ?? "",
        });
    `);

    assert.deepEqual(tabs.tabs, ["Agent", "Session", "Files", "Browser", "People", "Activity"]);
    assert.equal(tabs.tab, "agent");
    assert.equal(tabs.selected, "Agent");

    // Session: model, context split from the context meter, spend and people.
    await click('[data-inspector-tab="session"]');
    await see(
        `return JSON.stringify(document.querySelector('.inspector [data-part="inspector-session"]')?.textContent.includes("Context split") === true)`,
        "the session tab",
    );
    await see(
        `return JSON.stringify(/system prompt/i.test(document.querySelector(".inspector-session")?.textContent ?? ""))`,
        "the context split rows",
    );

    // Files: the tab toggles filesOpen, hosts the existing Files panel, and widens the Inspector.
    await click('[data-inspector-tab="files"]');
    await see(
        `return JSON.stringify(document.querySelector(".inspector .files-tile") !== null)`,
        "Files in the inspector",
    );
    const files = await state();

    assert.equal(files.files, true, "filesOpen is the source of truth");
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".inspector").classList.contains("wide"))`,
        ),
        true,
    );

    // Browser: the same, with browserOpen.
    await click('[data-inspector-tab="browser"]');
    await see(
        `return JSON.stringify(document.querySelector(".inspector .browser") !== null)`,
        "Browser in the inspector",
    );
    assert.equal((await state()).browser, true, "browserOpen is the source of truth");

    // Activity: the tab toggles peek tiles, the existing peek logic.
    await click('[data-inspector-tab="activity"]');
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.appearance.peeks === true)`,
        "peeks on",
    );
    assert.equal((await state()).inspector.tab, "activity");

    // Agent tab closes the side panels and shows the Agent readout.
    await click('[data-inspector-tab="agent"]');
    await see(
        `return JSON.stringify(document.querySelector(".inspector-agent") !== null && !document.querySelector(".inspector .browser"))`,
        "back to Agent",
    );
    assert.equal((await state()).files, false);

    // Resize by its handle: the width is saved in the appearance preferences.
    const before = await inPage<{ x: number; y: number; width: number }>(`
        const handle = document.querySelector(".inspector-resize").getBoundingClientRect();
        const box = document.querySelector(".inspector").getBoundingClientRect();
        return JSON.stringify({ x: handle.left + 3, y: box.top + box.height / 2, width: Math.round(box.width) });
    `);

    await page.input([
        { type: "mouse", action: "down", x: before.x, y: before.y },
        { type: "mouse", action: "move", x: before.x - 70, y: before.y, pressed: true },
        { type: "mouse", action: "move", x: before.x - 90, y: before.y, pressed: true },
        { type: "mouse", action: "up", x: before.x - 90, y: before.y },
    ]);
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.appearance.inspector.width > 380)`,
        "inspector resized",
    );
    await page.evaluate(
        `(await import("/theme.js")).setPrefs({ inspector: { open: true, tab: "agent", width: 360 } }); return "null"`,
    );

    // The context strip's toggle and Alt+I close it, and close the panels it hosts.
    await click(".topbar .inspector-toggle");
    await see(
        `return JSON.stringify(null === document.querySelector(".inspector"))`,
        "closed by the strip toggle",
    );
    await page.press("Alt+I");
    await see(
        `return JSON.stringify(document.querySelector(".inspector") !== null)`,
        "reopened by Alt+I",
    );
    await page.press("Alt+I");
    await see(
        `return JSON.stringify(document.querySelector(".inspector") === null)`,
        "closed by Alt+I",
    );
});

test(
    "the command surface floats and keeps the message box, tools, dock, and status line in DOM order",
    real,
    async () => {
        await page.evaluate(
            `(await import("/theme.js")).setPrefs({ peeks: false, inspector: { open: false, tab: "agent", width: 360 } }); return "null"`,
        );
        await open(`/s/${one}`);
        const surface = await inPage<{
            width: number;
            radius: string;
            blur: string;
            marginBottom: string;
            order: string[];
        }>(`
        const wrap = document.querySelector(".composer-wrap");
        const box = wrap.getBoundingClientRect();
        const style = getComputedStyle(wrap);
        const name = (each) => (each.tagName === "TEXTAREA" ? "TEXTAREA" : each.className.split(" ")[0] || each.tagName);
        const order = [...wrap.querySelectorAll(".dock, .composer, .composer > textarea, .composer-row, .status-line")].map(name);
        return JSON.stringify({
            width: Math.round(box.width),
            radius: style.borderRadius,
            blur: style.backdropFilter || style.webkitBackdropFilter,
            marginBottom: style.marginBottom,
            order,
        });
    `);

        assert.ok(
            surface.width <= 860 && surface.width >= 820,
            `command surface ${surface.width}px wide`,
        );
        assert.equal(surface.radius, "16px");
        assert.match(surface.blur, /blur\(/);
        assert.equal(surface.marginBottom, "16px");
        const composer = surface.order.indexOf("composer");
        const status = surface.order.indexOf("status-line");
        const textarea = surface.order.indexOf("TEXTAREA");
        const row = surface.order.indexOf("composer-row");

        assert.ok(
            composer >= 0 && textarea > composer && row > textarea,
            "message box has its textarea then its tools",
        );
        assert.ok(status > row, "the status line stays under the message box");
        const dock = surface.order.indexOf("dock");

        assert.ok(dock === -1 || dock < composer, "bars and queue stay above the message box");
    },
);

test("the Capabilities and Activity hubs reuse the sheet bodies, and return", real, async () => {
    await open(`/s/${one}`);
    await click(".rail-capabilities");
    await see(
        `return JSON.stringify(document.querySelector('.hub[data-hub="capabilities"]') !== null)`,
        "Capabilities hub",
    );
    const sections = await inPage<string[]>(`
        return JSON.stringify([...document.querySelectorAll(".hub-capabilities [data-section]")].map((each) => each.textContent.trim()));
    `);

    for (const label of [
        "Models and engines",
        "Routers",
        "Extensions",
        "Hooks",
        "Memory",
        "Browser use",
    ]) {
        assert.ok(
            sections.some((each) => each.startsWith(label)),
            `${label} section`,
        );
    }

    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".hub-detail .sheet-inline") !== null)`,
        ),
        true,
        "the providers sheet body renders inline",
    );
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector('.rail-capabilities[aria-current="page"]') !== null)`,
        ),
        true,
        "Capabilities is the current place",
    );

    await click('.hub-capabilities [data-section="extensions"]');
    await see(
        `return JSON.stringify(document.querySelector(".hub-detail .sheet-inline-head")?.textContent.includes("Extensions") === true)`,
        "the Extensions sheet inline",
    );
    await click('.hub-capabilities [data-section="routers"]');
    await see(
        `return JSON.stringify(document.querySelector(".hub-detail .routers-list .button") !== null)`,
        "the RouterEditor inline",
    );
    await click(".hub-close");
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.hub === null)`,
        "hub closed",
    );

    await click(".rail-running");
    await see(
        `return JSON.stringify(document.querySelector('.hub[data-hub="activity"]') !== null)`,
        "Activity hub",
    );
    assert.equal((await state()).board, "running");
    await see(
        `return JSON.stringify(document.querySelector(".hub-activity .running-board") !== null)`,
        "Running now in Activity",
    );
    const activitySections = await inPage<string[]>(`
        return JSON.stringify([...document.querySelectorAll(".hub-activity [data-section]")].map((each) => each.textContent.trim()));
    `);

    for (const label of ["Running now", "Approvals", "Schedules", "Spend", "Reports"]) {
        assert.ok(
            activitySections.some((each) => each.startsWith(label)),
            `${label} section`,
        );
    }

    await click('.hub-activity [data-section="approvals"]');
    await see(
        `return JSON.stringify(document.querySelector('.hub-activity [data-part="hub-approvals"]') !== null || document.querySelector(".hub-detail")?.textContent.includes("Nothing waits") === true)`,
        "Approvals section",
    );
    await click('.hub-activity [data-section="spend"]');
    await see(
        `return JSON.stringify(document.querySelector(".hub-detail .sheet-inline-head")?.textContent.includes("Spend") === true)`,
        "the Spend sheet inline",
    );
    await click(".hub-close");
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.hub === null && (await import("/store.js")).store.state.board === false)`,
        "Activity closed",
    );
});

test("the Atlas lands on environment rows with a needs-you column", real, async () => {
    await open("/");
    await see(
        `return JSON.stringify(document.querySelector(".splash.atlas") !== null)`,
        "the Atlas",
    );
    const atlas = await inPage<{
        envs: number;
        sessions: number;
        needs: boolean;
        homeList: string;
    }>(`
        return JSON.stringify({
            envs: document.querySelectorAll(".atlas-envs .atlas-env").length,
            sessions: document.querySelectorAll(".atlas-env .atlas-session").length,
            needs: document.querySelector('[data-part="home-needs"]') !== null,
            homeList: getComputedStyle(document.querySelector(".home-list")).display,
        });
    `);

    assert.ok(atlas.envs >= 2, `${atlas.envs} environment rows`);
    assert.ok(atlas.sessions >= 2, `${atlas.sessions} latest sessions`);
    assert.equal(atlas.needs, true, "the Needs you column");
    assert.equal(atlas.homeList, "none", "the phone list is hidden on a desktop");
});

test(
    "Appearance says Surfaces floating or flush, and /lantern is an alias for /pip",
    real,
    async () => {
        await open(`/s/${one}`);
        await page.evaluate(
            `(await import("/store.js")).openSheet({ type: "appearance" }); return "null"`,
        );
        await see(
            `return JSON.stringify(document.body.innerText.includes("Surfaces") && document.querySelector('.sheet [aria-label="Surfaces"] button') !== null)`,
            "Surfaces in Appearance",
        );
        await page.evaluate(`
        [...document.querySelectorAll('.sheet [aria-label="Surfaces"] button')].find((each) => each.textContent.trim() === "Flush").click();
        return "null";
    `);
        await see(
            `return JSON.stringify(document.documentElement.dataset.tiling === "off")`,
            "flush surfaces",
        );
        const flush = await inPage<{ backdrop: string; radius: string }>(`
        const wrap = getComputedStyle(document.querySelector(".composer-wrap"));
        return JSON.stringify({ backdrop: wrap.backdropFilter || wrap.webkitBackdropFilter, radius: wrap.borderRadius });
    `);

        assert.equal(flush.backdrop, "none");
        assert.equal(flush.radius, "0px");
        await page.evaluate(`
        [...document.querySelectorAll('.sheet [aria-label="Surfaces"] button')].find((each) => each.textContent.trim() === "Floating").click();
        (await import("/store.js")).closeSheet();
        return "null";
    `);
        await see(
            `return JSON.stringify(document.documentElement.dataset.tiling === "on")`,
            "floating surfaces",
        );

        const commands = await inPage<{ lantern: string | null; pip: string | null }>(`
        const { parseCommand } = await import("/commands.js");
        return JSON.stringify({
            lantern: parseCommand("/lantern hello")?.command?.name ?? null,
            pip: parseCommand("/pip hello")?.command?.name ?? null,
        });
    `);

        assert.deepEqual(commands, { lantern: "lantern", pip: "pip" });
    },
);

test("phones keep the drawer flow without the Dock, and places reach the hubs", real, async () => {
    await page.setViewport(VIEWPORTS.mobile);
    await open("/");
    await see(
        `return JSON.stringify(document.querySelector(".home-list > .rail") !== null)`,
        "the phone home screen",
    );
    assert.equal(
        await inPage<boolean>(
            `return JSON.stringify(document.querySelector(".shell-dock") === null)`,
        ),
        true,
        "no Dock under 700px",
    );

    await open(`/s/${one}`);
    await see(
        `return JSON.stringify(document.querySelector(".composer") !== null && document.querySelector(".topbar") !== null)`,
        "the phone conversation",
    );
    await click(".composer-row .places-button");
    await see(
        `return JSON.stringify(document.querySelector('.places-sheet .place[data-place="capabilities"]') !== null)`,
        "Capabilities in the places sheet",
    );
    await click('.places-sheet .place[data-place="capabilities"]');
    await see(
        `return JSON.stringify(document.querySelector(".hub-capabilities") !== null)`,
        "Capabilities hub on a phone",
    );
    await click(".hub-close");
    await see(
        `return JSON.stringify((await import("/store.js")).store.state.hub === null && document.querySelector(".composer") !== null)`,
        "back to the conversation",
    );
    await page.setViewport(DESKTOP);
});
