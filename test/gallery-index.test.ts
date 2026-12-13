// The gallery index that HADAL ships in site/: it reads as an index, and every file it pins is the file in this
// repository. The build that publishes it is scripts/build-gallery-index.mjs; the modules it lists are the tested
// examples in docs/examples/, and test/docs-examples.test.ts checks what each entry declares.
import { POCKET_API } from "../src/server/extension-web.ts";
import { parseIndex } from "../src/server/gallery/entry.ts";
import { pocketVersion } from "../src/server/versions.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const INDEX = fileURLToPath(new URL("../site/gallery/index.json", import.meta.url));
const EXAMPLES = fileURLToPath(new URL("../docs/examples/", import.meta.url));

test("the shipped gallery index reads, and pins the files here", () => {
    const index = parseIndex(readFileSync(INDEX, "utf8"), {
        api: POCKET_API,
        version: pocketVersion(),
    });

    assert.deepEqual(index.invalid, []);
    assert.equal(index.incompatible, 0);
    assert.equal(index.entries.length, 6);

    for (const entry of index.entries) {
        assert.equal(entry.source.repo, "T-Crypt/hadal");
        assert.equal(entry.source.path, "docs/examples");
        assert.ok(entry.files.some((file) => file.name === `${entry.name}.ts`));

        for (const file of entry.files) {
            const bytes = readFileSync(join(EXAMPLES, file.name));

            assert.equal(bytes.length, file.size, `${entry.name}/${file.name} size`);
            assert.equal(
                createHash("sha256").update(bytes).digest("hex"),
                file.sha256,
                `${entry.name}/${file.name} SHA-256`,
            );
        }
    }
});
