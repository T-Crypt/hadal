// Builds the gallery index that HADAL ships in site/, from the tested example modules in docs/examples/.
//
// Each entry pins one module at a commit of this repository, with each file's SHA-256 and size, and what the module
// installs. The index at site/gallery/index.json is published by the Pages workflow at
// https://t-crypt.github.io/hadal/gallery/index.json, which the gallery reads by default
// (DEFAULT_INDEX in src/server/gallery.ts). test/gallery-index.test.ts checks that this file is valid and matches the
// files here; test/docs-examples.test.ts checks each entry's `declares` against the module as it loads.
//
// Usage: npm run gallery:index -- [--commit <sha>] [--out <path>]
// The commit defaults to origin/main, which is public; a file that does not match the working tree is reported.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE = "docs/examples";
const AUTHOR = { name: "T-Crypt", github: "T-Crypt" };
const MIN_POCKET = "0.29.0";

/** One entry, with the files and what the module declares (test/docs-examples.test.ts proves both). */
const ENTRIES = [
    {
        name: "clock",
        title: "Clock",
        description:
            "The date and time in any time zone, with a /clock-zone command that sets the zone for a session.",
        tags: ["time", "clock", "tool", "command"],
        files: ["clock.ts"],
        declares: {
            extensions: ["example-clock"],
            tools: ["clock"],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: [],
            client: null,
            access: "owner",
            commands: ["conversation clock-zone"],
        },
    },
    {
        name: "my-words",
        title: "Word count",
        description:
            "Counts the words in a text, with a /my-words command for people and a tool for HADAL.",
        tags: ["text", "words", "tool", "command"],
        files: ["my-words.ts"],
        declares: {
            extensions: ["my-words"],
            tools: ["my_word_count"],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: [],
            client: null,
            access: "owner",
            commands: ["conversation my-words"],
        },
    },
    {
        name: "read-page",
        title: "Read page",
        description: "Reads the text of a public web page and gives it to HADAL, fenced as data.",
        tags: ["web", "read", "page", "tool"],
        files: ["read-page.ts"],
        declares: {
            extensions: ["read-page"],
            tools: ["read_page"],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: [],
            client: null,
            access: "owner",
        },
    },
    {
        name: "quiet-note",
        title: "Quiet note",
        description:
            "A note the transcript folds to one line, while HADAL still reads every word of it.",
        tags: ["note", "transcript", "tool"],
        pocketApi: 2,
        files: ["quiet-note.ts", "quiet-note.js"],
        declares: {
            extensions: ["example-quiet-note"],
            tools: ["quiet_note"],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: [],
            client: "owner",
            access: "owner",
        },
    },
    {
        name: "server-status",
        title: "Server status",
        description:
            "A page on the rail with this machine's load, memory, and uptime, live while it shows.",
        tags: ["server", "status", "page", "monitor"],
        pocketApi: 1,
        files: ["server-status.ts", "server-status.js"],
        declares: {
            extensions: [],
            tools: [],
            readOnlyTools: [],
            hooks: [],
            sections: [],
            wraps: [],
            routes: ["GET status"],
            client: "owner",
            access: "owner",
        },
    },
    {
        name: "no-force-push",
        title: "No force-push",
        description: "Blocks git force-pushes and tells HADAL why, so it pushes normally instead.",
        tags: ["git", "guard", "hook"],
        pocketApi: 1,
        files: ["no-force-push.ts"],
        declares: {
            extensions: ["example-no-force-push"],
            tools: [],
            readOnlyTools: [],
            hooks: ["beforeTool"],
            sections: ["no_force_push"],
            wraps: [],
            routes: [],
            client: null,
            access: "owner",
        },
    },
];

const args = process.argv.slice(2);

const value = (name, fallback) => {
    const at = args.indexOf(name);

    return at === -1 ? fallback : args[at + 1];
};

const commit =
    value("--commit", "") ||
    execFileSync("git", ["rev-parse", "origin/main"], { cwd: REPO, encoding: "utf8" }).trim();
const out = resolve(REPO, value("--out", "site/gallery/index.json"));

if (!/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`Not a full commit id: ${commit}`);
}

/** A file's bytes at the pinned commit, read from git; the working copy is only for a readable diff. */
function atCommit(path) {
    return execFileSync("git", ["show", `${commit}:${path}`], { cwd: REPO, maxBuffer: 2 ** 20 });
}

const entries = ENTRIES.map((entry) => {
    const files = entry.files.map((file) => {
        const path = `${SOURCE}/${file}`;
        const bytes = atCommit(path);

        try {
            const here = readFileSync(join(REPO, path));

            if (!here.equals(bytes)) {
                console.error(
                    `${path} differs from ${commit.slice(0, 7)}; the pin is older than the file`,
                );
            }
        } catch {
            console.error(`${path} is at ${commit.slice(0, 7)} but not in the working tree`);
        }

        return {
            name: file,
            sha256: createHash("sha256").update(bytes).digest("hex"),
            size: bytes.length,
        };
    });

    return {
        name: entry.name,
        title: entry.title,
        description: entry.description,
        tags: entry.tags,
        author: AUTHOR,
        version: "1.0.0",
        source: { repo: "T-Crypt/hadal", commit, path: SOURCE },
        files,
        pocketApi: entry.pocketApi ?? 2,
        minPocket: MIN_POCKET,
        declares: entry.declares,
    };
});

const index = {
    format: 1,
    name: "HADAL gallery",
    repo: "https://github.com/T-Crypt/hadal",
    extensions: entries,
};

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(index, null, 4)}\n`);
console.log(`${entries.length} entries from ${commit.slice(0, 7)} written to ${out}`);
