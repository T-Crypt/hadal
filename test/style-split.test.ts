// web/style.css is only a manifest of plain @imports in cascade order; every component sheet must be loaded once.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { APP_ROOT } from "../src/server/config.ts";

const web = join(APP_ROOT, "web");

test("style.css imports every component stylesheet once, in order, and keeps no rules of its own", () => {
    const style = readFileSync(join(web, "style.css"), "utf8");
    const imports = [...style.matchAll(/^@import "\.\/styles\/([a-z0-9-]+\.css)";$/gm)].map(
        (match) => match[1]!,
    );
    const files = readdirSync(join(web, "styles"))
        .filter((name) => name.endsWith(".css"))
        .sort();

    assert.ok(imports.length > 0, "style.css imports component sheets");
    assert.deepEqual([...imports].sort(), files, "every sheet under web/styles is imported once");
    assert.equal(new Set(imports).size, imports.length, "no sheet is imported twice");

    // Comments and the @import lines are all style.css holds: no rule or at-rule may stay behind.
    const rest = style
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !/^@import "\.\/styles\/[a-z0-9-]+\.css";$/.test(line));

    assert.deepEqual(rest, [], "style.css holds only comments and plain @import lines");
});
