// Auto-archive (`auto-archive.ts`, `extensions/auto-archive.ts`): idle sessions archive in batches, others stay, and
// nothing is deleted; the module is on by default with its setting in Extensions.
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import {
    type App,
    cleanUp,
    context,
    lastText,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import { SessionActivityDoc, SessionsDoc } from "../src/server/docs.ts";

const DAY = 24 * 60 * 60 * 1000;
const BASELINE = Date.UTC(2026, 11, 22, 12, 0);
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
const dataDir = join(root, "auto-archive");
let app: App;

before(async () => {
    app = await openApp(model, dataDir);
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function age(id: ConversationId, updatedAt: number): Promise<void> {
    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        assert.ok(meta, "the session is catalogued");
        meta.updatedAt = updatedAt;
        (await tx.doc(SessionActivityDoc, id)).at = updatedAt;
    }, context);
}

async function oldSession(updatedAt = BASELINE - 40 * DAY): Promise<ConversationId> {
    const id = await newSession(app);

    await age(id, updatedAt);

    return id;
}

const module = () => app.loader.list().find((each) => each.file === "auto-archive.ts");

test("the module is on by default and its setting reaches the app", () => {
    const loaded = module();

    assert.ok(loaded, "auto-archive.ts is loaded");
    assert.equal(loaded.enabled, true);
    assert.equal(loaded.title, "Auto-archive");
    assert.match(loaded.summary, /^Auto-archive keeps HADAL lean/);
    assert.ok(app.loader.extensionNames().includes("pocket-auto-archive"));
    assert.equal(app.autoArchive.idleDays, 30);

    app.setExtensionSettings(owner(app), "auto-archive", { idleDays: 7 });
    assert.equal(app.autoArchive.idleDays, 7);
    app.setExtensionSettings(owner(app), "auto-archive", { idleDays: 30 });
    assert.equal(app.autoArchive.idleDays, 30);
});

test("the owner can turn auto-archive off and on", async () => {
    await app.setExtensionEnabled(owner(app), "auto-archive.ts", false);
    assert.equal(module()?.enabled, false);
    assert.ok(!app.loader.extensionNames().includes("pocket-auto-archive"));

    await app.setExtensionEnabled(owner(app), "auto-archive.ts", true);
    assert.equal(module()?.enabled, true);
    assert.ok(app.loader.extensionNames().includes("pocket-auto-archive"));
});

test("idle sessions archive while recent, busy, archived, Lantern, and repeating sessions stay", async () => {
    const old1 = await oldSession();
    const old2 = await oldSession(BASELINE - 35 * DAY);
    const oldUpdatedAt = app.sessionMeta(old1)!.updatedAt;
    const recent = await oldSession(BASELINE - 29 * DAY);
    const archived = await oldSession();

    await app.commands.updateSession(archived, owner(app), { archived: true });

    const repeating = await oldSession();

    await app.schedules.add(repeating, { when: "every 10m", text: "ping", zone: "UTC" });
    await age(repeating, BASELINE - 40 * DAY);

    const busy = await newSession(app);
    const { submissionId } = await app.commands.submit(busy, owner(app), {
        text: "hold",
        requestId: crypto.randomUUID(),
    });

    await until(() => app.isBusy(busy) && releaseHold !== undefined, "the run to wait");
    await age(busy, BASELINE - 40 * DAY);

    const lantern = await app.pip.ensure(owner(app));

    await age(lantern, BASELINE - 40 * DAY);

    try {
        const result = await app.autoArchive.run(BASELINE);

        assert.deepEqual(result, { archived: 2, batches: 1, skipped: 4 });
        assert.equal(app.sessionMeta(old1)?.archived, true);
        assert.equal(app.sessionMeta(old2)?.archived, true);
        assert.equal(
            app.sessionMeta(old1)?.updatedAt,
            oldUpdatedAt,
            "archiving leaves updatedAt alone",
        );
        assert.equal(app.sessionMeta(recent)?.archived, undefined);
        assert.equal(app.sessionMeta(repeating)?.archived, undefined);
        assert.equal(app.sessionMeta(busy)?.archived, undefined);
        assert.equal(app.sessionMeta(lantern)?.archived, undefined);
        assert.equal(app.isBusy(busy), true);
    } finally {
        releaseHold?.();
        releaseHold = undefined;
        await (await app.harness.submission(submissionId, context))!.wait(context);
        await age(busy, BASELINE);

        for (const item of await app.schedules.list(repeating)) {
            await app.schedules.cancel(repeating, item.id);
        }

        await age(repeating, BASELINE);
    }
});

test("archiving deletes no entries or documents", async () => {
    const id = await newSession(app);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "keep this",
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await age(id, BASELINE - 40 * DAY);

    const entries = (await app.transcripts.allEntries(id, true)).length;
    const agent = JSON.stringify(await app.harness.snapshot(AgentDoc, id, context));

    assert.ok(entries > 0);
    assert.notEqual(agent, "undefined");

    const result = await app.autoArchive.run(BASELINE);

    assert.equal(result.archived, 1);
    assert.equal(app.sessionMeta(id)?.archived, true);
    assert.equal((await app.transcripts.allEntries(id, true)).length, entries);
    assert.equal(
        JSON.stringify(await app.harness.snapshot(AgentDoc, id, context)),
        agent,
        "the session's documents remain as they were",
    );
    assert.equal(
        app.sessions().some((session) => session.id === Number(id)),
        true,
    );
});

test("recent activity keeps a session with an old catalogue time active", async () => {
    const id = await newSession(app);
    const { submissionId } = await app.commands.submit(id, owner(app), {
        text: "recent work",
        requestId: crypto.randomUUID(),
    });

    await (await app.harness.submission(submissionId, context))!.wait(context);
    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionsDoc)).items[String(id)]!.updatedAt = BASELINE - 90 * DAY;
    }, context);

    assert.equal(app.sessionMeta(id)?.updatedAt, BASELINE - 90 * DAY);
    await app.autoArchive.run(BASELINE);
    assert.equal(
        app.sessionMeta(id)?.archived,
        undefined,
        "the recent message's activity keeps it active",
    );
});

test("archiving runs in batches of 50 commits and is idempotent", async () => {
    const ids: ConversationId[] = [];

    for (let index = 0; index < 55; index += 1) {
        ids.push(await oldSession());
    }

    const first = await app.autoArchive.run(BASELINE);

    assert.equal(first.archived, 55);
    assert.equal(first.batches, 2);
    assert.ok(ids.every((id) => app.sessionMeta(id)?.archived === true));

    const again = await app.autoArchive.run(BASELINE);

    assert.equal(again.archived, 0);
    assert.equal(again.batches, 0);
    assert.ok(ids.every((id) => app.sessionMeta(id)?.archived === true));
});

test("idleDays 0 disables auto-archive", async () => {
    const id = await oldSession();

    app.autoArchive.idleDays = 0;

    try {
        assert.deepEqual(await app.autoArchive.run(BASELINE), {
            archived: 0,
            batches: 0,
            skipped: 0,
        });
        assert.equal(app.sessionMeta(id)?.archived, undefined);
    } finally {
        app.autoArchive.idleDays = 5000;
        assert.equal(app.autoArchive.idleDays, 3650);
        app.autoArchive.idleDays = -5;
        assert.equal(app.autoArchive.idleDays, 0);
        app.autoArchive.idleDays = 30;
        await age(id, BASELINE);
    }
});
