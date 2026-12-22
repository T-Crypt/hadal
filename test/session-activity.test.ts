// Session activity: messages write a conversation document instead of the catalogue, the list follows it, and tabs
// hear of one touched session.
import {
    type App,
    cleanUp,
    context,
    fakeTab,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { CommitPublication, ConversationId } from "@earendil-works/pi-durable";
import { SessionActivityDoc, SessionsDoc } from "../src/server/docs.ts";

let app: App;
const open = () => openApp(scriptedModel(), join(root, "activity-data"));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const tick = () => pause(5);

function watch(app: App): { publications: CommitPublication[]; stop: () => void } {
    const publications: CommitPublication[] = [];
    const observation = app.harness.observeCommits({
        advance: (publication) => {
            publications.push(publication);
        },
        end: () => {},
    });

    return { publications, stop: () => observation.detach() };
}

function documentKinds(publications: readonly CommitPublication[]): {
    kind: string;
    conversationId: ConversationId | undefined;
}[] {
    return publications.flatMap((publication) =>
        publication.changes.flatMap((change) =>
            change.type === "document"
                ? [{ kind: change.record.kind, conversationId: change.conversationId }]
                : [],
        ),
    );
}

before(async () => {
    app = await open();
});

after(async () => {
    await app?.close();
    cleanUp();
});

test("a message writes activity and moves the session up without a catalogue delta", async () => {
    const first = await newSession(app);

    await say(app, first, "first message");
    await tick();
    const second = await newSession(app);

    await say(app, second, "second message");
    await tick();
    const observed = watch(app);

    try {
        await say(app, first, "third message");
    } finally {
        observed.stop();
    }

    const kinds = documentKinds(observed.publications);
    const activity = await app.harness.snapshot(SessionActivityDoc, first, context);

    assert.ok(activity !== undefined && activity.at > 0, "the message wrote its activity");
    assert.ok(
        kinds.some(
            (change) =>
                change.kind === SessionActivityDoc.definition.kind &&
                change.conversationId === first,
        ),
        "the activity document changed",
    );
    assert.ok(
        !kinds.some((change) => change.kind === SessionsDoc.definition.kind),
        "the session catalogue did not change",
    );

    const listed = app.sessions();
    const entry = listed.find((session) => session.id === Number(first));

    assert.ok(entry !== undefined && entry.updatedAt >= activity.at);
    assert.equal(listed[0]?.id, Number(first), "the session that got the message is on top");
});

test("a first message writes the provisional title and activity in one commit", async () => {
    const id = await newSession(app);
    const observed = watch(app);

    try {
        await say(app, id, "a fresh first message");
    } finally {
        observed.stop();
    }

    const both = observed.publications.some((publication) => {
        const kinds = documentKinds([publication]).map((change) => change.kind);

        return (
            kinds.includes(SessionsDoc.definition.kind) &&
            kinds.includes(SessionActivityDoc.definition.kind)
        );
    });

    assert.equal(both, true, "the title and activity share one commit");
    assert.equal(app.sessionMeta(id)?.title, "a fresh first message");
});

test("a rename writes the title and moves the session up in one commit", async () => {
    const older = await newSession(app);

    await tick();
    const newer = await newSession(app);

    await say(app, newer, "newer message");
    await tick();
    assert.equal(app.sessions()[0]?.id, Number(newer));
    const observed = watch(app);

    try {
        await app.commands.updateSession(older, owner(app), { title: "Renamed here" });
    } finally {
        observed.stop();
    }

    const publications = observed.publications.filter((publication) =>
        publication.changes.some(
            (change) =>
                change.type === "document" && change.record.kind === SessionsDoc.definition.kind,
        ),
    );

    assert.equal(publications.length, 1, "the rename is one catalogue commit");
    assert.equal(app.sessionMeta(older)?.title, "Renamed here");

    const listed = app.sessions();

    assert.equal(listed[0]?.id, Number(older), "the renamed session moved up");
    assert.equal(listed[0]?.title, "Renamed here");

    const beforeArchive = app.sessionMeta(newer)?.updatedAt;

    await app.commands.updateSession(newer, owner(app), { archived: true });
    assert.equal(app.sessionMeta(newer)?.updatedAt, beforeArchive, "archiving does not move it");
});

test("a missing activity document falls back to the catalogue updatedAt", async () => {
    const older = await newSession(app);
    const newer = await newSession(app);

    assert.equal(await app.harness.snapshot(SessionActivityDoc, older, context), undefined);

    await app.harness.commit(async (tx) => {
        const sessions = (await tx.doc(SessionsDoc)).items;

        sessions[String(older)]!.updatedAt = 1000;
        sessions[String(newer)]!.updatedAt = 2000;
    }, context);

    const listed = app.sessions();
    const olderAt = listed.findIndex((session) => session.id === Number(older));
    const newerAt = listed.findIndex((session) => session.id === Number(newer));

    assert.equal(listed[olderAt]?.updatedAt, 1000);
    assert.equal(listed[newerAt]?.updatedAt, 2000);
    assert.ok(newerAt < olderAt, "the newer catalogue time comes first");
});

test("a fork starts with no inherited activity", async () => {
    const parent = await newSession(app);

    await say(app, parent, "parent message");
    const at = Date.now() + 50_000;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionActivityDoc, parent)).at = at;
    }, context);
    const { id: fork } = await app.commands.fork(parent, owner(app), {});
    const activity = await app.harness.snapshot(SessionActivityDoc, fork, context);
    const meta = app.sessionMeta(fork)!;

    assert.equal(activity?.at ?? 0, 0, "the fork inherited no activity time");
    assert.equal(
        app.sessions().find((session) => session.id === Number(fork))?.updatedAt,
        meta.updatedAt,
    );
});

test("session-touched goes once per activity commit to the tabs that may see the session", async () => {
    const shown = await newSession(app);
    const hidden = await newSession(app);
    const guest = app.config.addUser("Sam", "guest", [String(hidden)]);
    const ownerTab = fakeTab(shown, owner(app));
    const guestTab = fakeTab(hidden, guest.user);

    await app.attach(ownerTab.client);
    await app.attach(guestTab.client);

    try {
        await pause(600);
        const ownerLists = ownerTab.events.filter((each) => each.event === "sessions").length;
        const at = Date.now() + 5000;

        await app.harness.commit(async (tx) => {
            (await tx.doc(SessionActivityDoc, shown)).at = at;
        }, context);

        await until(
            () =>
                ownerTab.events.some(
                    (each) => each.event === "session-touched" && each.data.id === Number(shown),
                ),
            "the touched session",
        );
        await pause(600);

        const touched = ownerTab.events.filter(
            (each) => each.event === "session-touched" && each.data.id === Number(shown),
        );

        assert.equal(touched.length, 1, "one event for one activity commit");
        assert.equal(touched[0]?.data.at, Math.max(app.sessionMeta(shown)!.updatedAt, at));
        assert.equal(
            guestTab.events.some(
                (each) => each.event === "session-touched" && each.data.id === Number(shown),
            ),
            false,
            "a scoped person does not hear of a session they cannot see",
        );
        assert.equal(
            ownerTab.events.filter((each) => each.event === "sessions").length,
            ownerLists,
            "activity alone does not schedule the full list",
        );
    } finally {
        app.detach(ownerTab.client);
        app.detach(guestTab.client);
        app.config.removeUser(guest.user.id);
    }
});

test("a restart keeps the order from stored activity", async () => {
    const older = await newSession(app);

    await tick();
    const newer = await newSession(app);

    await say(app, newer, "newer message");
    await tick(); // the older session's activity

    await say(app, older, "older message");
    const at = Date.now() + 500_000;

    await app.harness.commit(async (tx) => {
        (await tx.doc(SessionActivityDoc, older)).at = at;
    }, context);
    const activity = await app.harness.snapshot(SessionActivityDoc, older, context);

    await app.close();
    app = await open();

    const listed = app.sessions();
    const entry = listed.find((session) => session.id === Number(older));

    assert.ok(activity !== undefined);
    assert.ok(entry !== undefined && entry.updatedAt >= activity.at);
    assert.equal(listed[0]?.id, Number(older), "the last active session comes first again");
});
