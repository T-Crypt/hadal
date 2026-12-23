// The internal rename keeps stored data formats, persistence keys, and old names working where they are part of
// an external surface or stored data. These checks hold those guarantees in place.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    BACKGROUND_MARKER,
    LEGACY_BACKGROUND_MARKER,
    carriesMarker,
} from "../src/server/background.ts";
import {
    ArtifactBodyDoc,
    ArtifactStateDoc,
    ArtifactsDoc,
    ChatDoc,
    DesignCommentsDoc,
    FolderFavoritesDoc,
    HeldDoc,
    MemoryDoc,
    NotesDoc,
    ScheduleDoc,
    SessionActivityDoc,
    SessionsDoc,
} from "../src/server/docs.ts";
import {
    COMMAND_ENTRY,
    CONTEXT_BLOCK,
    FROM_PI_ENTRY,
    NOTE_ENTRY,
    SHELL_ENTRY,
} from "../src/server/entry-format.ts";
import { COMMAND_TASK } from "../src/server/extension-commands.ts";
import {
    OLDEST_HADAL_API,
    OLDEST_POCKET_API,
    HADAL_API,
    POCKET_API,
} from "../src/server/extension-web.ts";
import { HadalApp, PocketApp } from "../src/server/app.ts";
import {
    hadalPackage,
    hadalVersion,
    pocketPackage,
    pocketVersion,
    HADAL_VERSION,
    POCKET_VERSION,
} from "../src/server/versions.ts";

test("stored document kinds and entry kinds keep their pocket.* names", () => {
    const kinds: [string, string][] = [
        [SessionActivityDoc.definition.kind, "pocket.activity"],
        [SessionsDoc.definition.kind, "pocket.sessions"],
        [HeldDoc.definition.kind, "pocket.held"],
        [FolderFavoritesDoc.definition.kind, "pocket.folder-favorites"],
        [ArtifactsDoc.definition.kind, "pocket.artifacts"],
        [ArtifactBodyDoc.definition.kind, "pocket.artifact-body"],
        [ArtifactStateDoc.definition.kind, "pocket.artifact-state"],
        [ChatDoc.definition.kind, "pocket.chat"],
        [NotesDoc.definition.kind, "pocket.notes"],
        [ScheduleDoc.definition.kind, "pocket.schedules"],
        [MemoryDoc.definition.kind, "pocket.memory"],
        [DesignCommentsDoc.definition.kind, "pocket.design-comments"],
    ];

    for (const [actual, expected] of kinds) {
        assert.equal(actual, expected);
    }

    assert.equal(CONTEXT_BLOCK, "<pocket-context");
    assert.equal(NOTE_ENTRY, "pocket.note");
    assert.equal(SHELL_ENTRY, "pocket.shell");
    assert.equal(FROM_PI_ENTRY, "pocket.from-pi");
    assert.equal(COMMAND_ENTRY, "pocket.extension-command");
    assert.equal(COMMAND_TASK, "pocket.extension-command");
});

test("renamed internal aliases still resolve to their HADAL names", () => {
    assert.equal(HadalApp, PocketApp);
    assert.equal(hadalVersion, pocketVersion);
    assert.equal(hadalPackage, pocketPackage);
    assert.equal(HADAL_API, POCKET_API);
    assert.equal(OLDEST_HADAL_API, OLDEST_POCKET_API);
    assert.equal(HADAL_VERSION, POCKET_VERSION);
});

test("background task markers accept the current and legacy environment variable names", () => {
    assert.equal(BACKGROUND_MARKER, "HADAL_BACKGROUND");
    assert.equal(LEGACY_BACKGROUND_MARKER, "PI_POCKET_BACKGROUND");
    assert.equal(carriesMarker("HADAL_BACKGROUND=a#1/2\0", "a#1/2"), true);
    assert.equal(carriesMarker("PI_POCKET_BACKGROUND=a#1/2\0", "a#1/2"), true);
    assert.equal(carriesMarker("HADAL_BACKGROUND=a#1/2\0", "other"), false);
});
