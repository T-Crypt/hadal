// Write `/hadal/docs/versions.json` for the docs version picker: the current HADAL version, then every archived
// `vX.Y.Z/` folder beside it, newest first. A fresh build has no archive folders and gets only its own version.
// Run by the docs build after output is written and again by the Pages workflow after archived builds are copied in:
//
//   node scripts/versions.mjs <docs-output-folder> [current-version]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION_DIR = /^v(\d+\.\d+\.\d+)$/;

/** Compare two `major.minor.patch` versions numerically; newest is greater. */
export function compareVersions(left, right) {
    const a = left.split(".").map(Number);
    const b = right.split(".").map(Number);

    for (let index = 0; index < 3; index++) {
        if (a[index] !== b[index]) {
            return (a[index] ?? 0) - (b[index] ?? 0);
        }
    }

    return 0;
}

/** The stable versions archived as `vX.Y.Z/` folders directly inside `folder`. */
export function archivedVersions(folder) {
    if (!existsSync(folder)) {
        return [];
    }

    const found = [];

    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const match = entry.isDirectory() ? VERSION_DIR.exec(entry.name) : null;

        if (match !== null) {
            found.push(match[1]);
        }
    }

    return found;
}

/** Write versions.json into `folder` for `current` plus any archived folders there and `extra` versions given. */
export function writeVersions(folder, current, extra = []) {
    const versions = [...new Set([current, ...extra, ...archivedVersions(folder)])]
        .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
        .sort((left, right) => compareVersions(right, left));
    const doc = { current, versions };

    writeFileSync(join(folder, "versions.json"), `${JSON.stringify(doc, null, 4)}\n`);

    return doc;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const folder = process.argv[2];

    if (folder === undefined) {
        console.error("Usage: node scripts/versions.mjs <docs-output-folder> [current-version]");
        process.exit(2);
    }

    const current =
        process.argv[3] ??
        JSON.parse(
            readFileSync(
                join(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"),
                "utf8",
            ),
        ).version;
    const doc = writeVersions(folder, current);

    console.log(`versions.json: ${doc.versions.join(", ")} (current ${doc.current})`);
}
