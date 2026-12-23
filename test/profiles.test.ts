// Model profiles: the built-in architecture table, owner overrides with strict validation and reload, local model
// metadata (models.json and llama-swap facts), and the compaction threshold derived from a served context window.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { compactionReader } from "../src/server/compaction.ts";
import { DEFAULT_PROFILE, type Profile } from "../src/server/profiles/schema.ts";
import { Profiles } from "../src/server/profiles/store.ts";
import { summaryReserve } from "../src/server/compaction.ts";

const root = mkdtempSync(join(tmpdir(), "hadal-profiles-"));

after(() => {
    rmSync(root, { recursive: true, force: true });
});

let count = 0;

function freshDir(): string {
    const dir = join(root, `case-${String(++count)}`);

    mkdirSync(join(dir, "profiles"), { recursive: true });

    return dir;
}

function writeJson(path: string, value: unknown): void {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

const model = (provider: string, id: string, contextWindow = 131_072) => ({
    provider,
    id,
    contextWindow,
    maxTokens: 16_384,
});

test("built-in table selects Qwen3.5 dense and MoE, Qwen4 exp and dense, and defaults unknown or incomplete facts", () => {
    const profiles = new Profiles();

    const dense = profiles.selectForSpec("x/q", {
        architecture: "qwen35",
        experts: 0,
        contextWindow: 131_072,
    });
    const moe = profiles.selectForSpec("x/q", {
        architecture: "qwen35",
        experts: 8,
        contextWindow: 131_072,
    });
    const exp = profiles.selectForSpec("x/q", { architecture: "qwen4exp", experts: 8 });
    const q4dense = profiles.selectForSpec("x/q", {
        architecture: "qwen4",
        experts: 0,
        contextWindow: 262_144,
    });

    assert.equal(dense.name, "qwen35-dense");
    assert.equal(dense.source, "architecture");
    assert.match(dense.reason, /qwen35.*experts 0.*qwen35-dense/);
    assert.equal(moe.name, "qwen35-moe");
    assert.equal(exp.name, "qwen4exp");
    assert.equal(q4dense.name, "qwen4-dense");

    // The placeholder is seeded from qwen35-dense, field for field.
    assert.deepEqual(q4dense.profile, dense.profile);
    assert.equal(q4dense.profile.thinking.roles.plan, "high");
    assert.equal(q4dense.profile.thinking.roles.implement, "low");

    // Unknown architecture, or Qwen3.5 without its expert count, falls back safely to default.
    assert.equal(profiles.selectForSpec("x/m", { architecture: "llama" }).name, "default");
    assert.equal(profiles.selectForSpec("x/m", { architecture: "qwen35" }).name, "default");
    assert.equal(profiles.selectForSpec("x/m", {}).name, "default");
    assert.deepEqual(profiles.selectForSpec("x/m", {}).profile, DEFAULT_PROFILE);
    assert.equal(DEFAULT_PROFILE.loopGuard.repeats, 3);
    assert.equal(DEFAULT_PROFILE.read.limit, 500);
    assert.equal(DEFAULT_PROFILE.toolRepair, "lenient");
    assert.equal(DEFAULT_PROFILE.fork, "allowed");
    assert.equal(DEFAULT_PROFILE.promptTail.mode, "append-only");
    assert.equal(DEFAULT_PROFILE.editStyle, null);
});

test("profile editStyle validates exact, anchored and null, inherits, and refuses anything else", () => {
    const dir = freshDir();
    const warnings: string[] = [];

    writeJson(join(dir, "profiles", "table.json"), {
        profiles: {
            anchored: { extends: "default", editStyle: "anchored" },
            exact: { extends: "default", editStyle: "exact" },
            unanchored: { extends: "anchored", editStyle: null },
            bad: { extends: "default", editStyle: "maybe" },
        },
        models: {
            "x/anchored": { profile: "anchored" },
            "x/exact": { profile: "exact" },
            "x/unanchored": { profile: "unanchored" },
            "x/bad": { profile: "bad" },
        },
    });

    const profiles = new Profiles({ dataDir: dir, warn: (line) => warnings.push(line) });

    assert.equal(profiles.selectForSpec("x/anchored").profile.editStyle, "anchored");
    assert.equal(profiles.selectForSpec("x/exact").profile.editStyle, "exact");
    assert.equal(profiles.selectForSpec("x/unanchored").profile.editStyle, null);
    assert.equal(profiles.hasAnchoredEditStyle(), true);

    // A profile with a bad editStyle is skipped whole, and a model naming it falls back to default.
    assert.equal(profiles.has("bad"), false);
    assert.equal(profiles.selectForSpec("x/bad").name, "default");
    assert.equal(profiles.profile("bad"), undefined);
    assert.match(warnings.join("\n"), /bad.*editStyle must be null, "exact", or "anchored"/);

    const plain = freshDir();

    writeJson(join(plain, "profiles", "table.json"), {
        profiles: { anchored: { extends: "default", editStyle: "exact" } },
        models: { "x/anchored": { profile: "anchored" } },
    });
    assert.equal(new Profiles({ dataDir: plain }).hasAnchoredEditStyle(), false);
});

test("an owner rule can narrow a profile by context window and wins over the built-in rules", () => {
    const dir = freshDir();

    writeJson(join(dir, "profiles", "table.json"), {
        profiles: {
            "big-context": { extends: "default", read: { limit: 321 } },
        },
        rules: [{ architecture: "custom", minContextWindow: 200_000, profile: "big-context" }],
    });

    const profiles = new Profiles({ dataDir: dir });

    assert.equal(
        profiles.selectForSpec("x/small", { architecture: "custom", contextWindow: 131_072 }).name,
        "default",
    );

    const big = profiles.selectForSpec("x/big", {
        architecture: "custom",
        contextWindow: 262_144,
    });

    assert.equal(big.name, "big-context");
    assert.equal(big.profile.read.limit, 321);
    assert.match(big.reason, /profiles\/table\.json/);
});

test("owner profiles and model overrides merge over the built-in table, with strict precedence", () => {
    const dir = freshDir();

    writeJson(join(dir, "profiles", "table.json"), {
        profiles: {
            "local-qwen": {
                extends: "qwen35-dense",
                loopGuard: { repeats: 7 },
                read: { limit: 77 },
                promptTail: { note: "owner tail" },
            },
        },
        rules: [{ architecture: "qwen35", experts: 0, profile: "local-qwen" }],
        models: {
            "faux/pinned": {
                profile: "local-qwen",
                architecture: "qwen35",
                experts: 0,
                contextWindow: 65_536,
            },
        },
    });
    writeJson(join(dir, "profiles", "custom.json"), {
        name: "custom-profile",
        extends: "default",
        fork: "denied",
        compaction: { reserveFraction: 0.125, keepRecentTokens: 400 },
    });

    const profiles = new Profiles({ dataDir: dir });

    const byRule = profiles.selectForSpec("x/q", {
        architecture: "qwen35",
        experts: 0,
        contextWindow: 131_072,
    });

    assert.equal(byRule.name, "local-qwen");
    assert.equal(byRule.profile.loopGuard.repeats, 7);
    assert.equal(byRule.profile.read.limit, 77);
    assert.equal(byRule.profile.thinking.roles.review, "high", "inherited from qwen35-dense");
    assert.equal(byRule.profile.promptTail.note, "owner tail");
    assert.equal(profiles.profile("qwen35-dense")!.loopGuard.repeats, 4, "built-in untouched");

    const pinned = profiles.selectForSpec("faux/pinned", {
        architecture: "llama",
        experts: 0,
        contextWindow: 131_072,
    });

    assert.equal(pinned.name, "local-qwen");
    assert.equal(pinned.source, "override");
    assert.equal(pinned.facts.contextWindow, 65_536);
    assert.equal(pinned.facts.sources.contextWindow, "profiles");

    const custom = profiles.selectForSpec("x/c", { architecture: "custom-profile-nope" });

    assert.equal(custom.name, "default");
    assert.equal(profiles.has("custom-profile"), true);
    assert.equal(profiles.profile("custom-profile")!.fork, "denied");
    assert.equal(profiles.profile("custom-profile")!.compaction.reserveFraction, 0.125);
});

test("invalid owner files, fields, rules and entries are warned about and ignored with a safe fallback", () => {
    const dir = freshDir();
    const warnings: string[] = [];

    writeFileSync(join(dir, "profiles", "a-bad-json.json"), "{ not json");
    writeJson(join(dir, "profiles", "b-bad-profile.json"), {
        name: "broken",
        loopGuard: { repeats: 0 },
        unknownField: true,
    });
    writeJson(join(dir, "profiles", "c-bad-table.json"), {
        profiles: {
            "bad-extends": { extends: "missing", fork: "denied" },
            "bad-field": { read: { limit: "many" } },
        },
        rules: [
            { architecture: "good", profile: "missing-profile" },
            { architecture: "good", profile: "bad-field", minExperts: 5, maxExperts: 2 },
        ],
        models: {
            "x/wrong": { experts: -1 },
            "x/missing": { profile: "no-such-profile" },
        },
    });
    writeJson(join(dir, "profiles", "d-good.json"), {
        name: "good-profile",
        extends: "default",
        fork: "preferred",
    });
    writeJson(join(dir, "profiles", "table.json"), {
        models: { "x/bad-override": { architecture: "qwen35", experts: 0 } },
        rules: [{ architecture: "good", profile: "good-profile" }],
    });

    const profiles = new Profiles({
        dataDir: dir,
        warn: (line) => warnings.push(line),
        engineFacts: () => {
            throw new Error("engine metadata down");
        },
    });

    // A profile with a bad field is skipped whole; the table stays usable.
    assert.equal(profiles.has("broken"), false);
    assert.equal(profiles.has("bad-extends"), false);
    assert.equal(profiles.has("bad-field"), false);
    assert.equal(profiles.has("good-profile"), true);
    assert.equal(profiles.profile("good-profile")!.fork, "preferred");

    // Valid owner rule still works.
    assert.equal(profiles.selectForSpec("x/good", { architecture: "good" }).name, "good-profile");

    // Invalid model entries fall back to architecture or default rather than crashing.
    const badModel = profiles.selectForSpec("x/wrong", { architecture: "qwen35", experts: 0 });

    assert.equal(badModel.name, "qwen35-dense");
    assert.equal(profiles.selectForSpec("x/missing", { architecture: "llama" }).name, "default");

    // An invalid field in an otherwise valid override skips that profile; default remains.
    assert.equal(
        profiles.selectForSpec("x/whatever", { architecture: "qwen35", experts: 0 }).name,
        "qwen35-dense",
    );

    const all = warnings.join("\n");

    assert.match(all, /a-bad-json\.json: invalid JSON/);
    assert.match(all, /b-bad-profile\.json.*loopGuard\.repeats/);
    assert.match(all, /c-bad-table\.json.*bad-extends.*missing/);
    assert.match(all, /c-bad-table\.json.*unknown profile missing-profile/);
    assert.match(all, /c-bad-table\.json.*experts must be a whole number/);
    assert.match(all, /c-bad-table\.json models\[x\/wrong\].*ignored/);
    assert.match(all, /c-bad-table\.json models\[x\/missing\].*unknown profile/);
    assert.ok(profiles.warnings().length > 0);
});

test("odd models.json metadata is ignored with a warning and does not break detection", () => {
    const dir = freshDir();

    mkdirSync(join(dir, "agent"), { recursive: true });
    writeFileSync(join(dir, "agent", "models.json"), "{bad json");
    const warnings: string[] = [];
    const profiles = new Profiles({
        dataDir: dir,
        agentDir: join(dir, "agent"),
        warn: (line) => warnings.push(line),
    });

    assert.equal(profiles.selectForModel(model("p", "m")).name, "default");
    assert.match(warnings.join("\n"), /cannot read model metadata/);

    writeFileSync(
        join(dir, "agent", "models.json"),
        `${JSON.stringify({
            providers: {
                p: {
                    models: [
                        { id: "odd", architecture: 42, experts: "many", contextWindow: -1 },
                        { id: "qwen", architecture: "qwen35", experts: 8, contextWindow: 131_072 },
                    ],
                },
            },
        })}\n`,
    );
    const freshWarnings: string[] = [];
    const reloaded = new Profiles({
        dataDir: dir,
        agentDir: join(dir, "agent"),
        warn: (line) => freshWarnings.push(line),
    });

    const odd = reloaded.selectForModel(model("p", "odd"));

    assert.equal(odd.name, "default");
    assert.equal(odd.facts.architecture, undefined);
    assert.equal(freshWarnings.filter((line) => /odd/.test(line)).length, 3);

    const qwen = reloaded.selectForModel(model("p", "qwen"));

    assert.equal(qwen.name, "qwen35-moe");
    assert.equal(qwen.facts.architecture, "qwen35");
    assert.equal(qwen.facts.experts, 8);
    assert.equal(qwen.facts.sources.architecture, "models.json");
    assert.equal(qwen.facts.sources.contextWindow, "models.json");
});

test("engine metadata is used when configured, with profiles overrides ahead of it", () => {
    const dir = freshDir();

    writeJson(join(dir, "profiles", "table.json"), {
        models: {
            "local/override": { architecture: "qwen4exp", experts: 8 },
            "local/keep": { experts: 0 },
        },
    });
    const profiles = new Profiles({
        dataDir: dir,
        engineFacts: (m) =>
            m.id === "exact"
                ? { architecture: "qwen4exp", experts: 8, contextWindow: 524_288 }
                : { architecture: "qwen35", experts: 8 },
    });

    const engine = profiles.selectForModel(model("local", "exact"));

    assert.equal(engine.name, "qwen4exp");
    assert.equal(engine.facts.sources.architecture, "engine");
    assert.equal(engine.facts.sources.contextWindow, "engine");

    const override = profiles.selectForModel(model("local", "override"));

    assert.equal(override.name, "qwen4exp");
    assert.equal(override.facts.sources.architecture, "profiles");

    const keep = profiles.selectForModel(model("local", "keep"));

    assert.equal(keep.name, "qwen35-dense");
    assert.equal(keep.facts.experts, 0);
    assert.equal(keep.facts.sources.architecture, "engine");
    assert.equal(keep.facts.sources.experts, "profiles");
});

test("an owner edit applies on the next use without a restart, and deleting it restores the built-in", () => {
    const dir = freshDir();
    const file = join(dir, "profiles", "tuning.json");

    writeJson(file, {
        name: "tuning",
        extends: "default",
        loopGuard: { repeats: 2 },
    });
    writeJson(join(dir, "profiles", "table.json"), {
        models: { "faux/one": { profile: "tuning" } },
    });

    const profiles = new Profiles({ dataDir: dir });

    assert.equal(profiles.selectForSpec("faux/one").profile.loopGuard.repeats, 2);

    writeJson(file, {
        name: "tuning",
        extends: "default",
        loopGuard: { repeats: 6 },
        read: { limit: 1234 },
    });

    const changed = profiles.selectForSpec("faux/one");

    assert.equal(changed.profile.loopGuard.repeats, 6);
    assert.equal(changed.profile.read.limit, 1234);

    // The model mapping is removed: the built-in default is selected again.
    writeJson(join(dir, "profiles", "table.json"), {});
    assert.equal(
        profiles.selectForSpec("faux/one", { architecture: "qwen35", experts: 0 }).name,
        "qwen35-dense",
    );
    assert.equal(profiles.selectForSpec("faux/one").name, "default");
});

test("the compaction reader turns a profile reserveFraction into a threshold from the served context window", () => {
    const dir = freshDir();

    writeJson(join(dir, "profiles", "table.json"), {
        profiles: {
            compact: {
                extends: "default",
                compaction: { reserveFraction: 0.5, keepRecentTokens: 123 },
            },
            derived: {
                extends: "default",
                compaction: { reserveFraction: 0.1 },
            },
        },
        models: {
            "local/compact": { profile: "compact" },
            "local/derived": { profile: "derived" },
        },
    });

    const profiles = new Profiles({ dataDir: dir });
    const served = model("local", "compact", 100_000);

    const read = (settings: Record<string, unknown> = {}) =>
        compactionReader(
            SettingsManager.inMemory(settings),
            () => {},
            () => [served],
            () => {
                const snapshot = profiles.snapshot();

                return (each) => snapshot.profileForModel(each);
            },
        )();

    const profileValue = read();

    assert.equal(profileValue.modelOverrides?.["local/compact"]?.reserveTokens, 50_000);
    assert.equal(profileValue.modelOverrides?.["local/compact"]?.keepRecentTokens, 123);

    // Explicit settings always beat the profile: a general reserve, then a model's own reserve.
    const general = read({ compaction: { reserveTokens: 12_000, keepRecentTokens: 500 } });

    assert.equal(general.reserveTokens, 12_000);
    assert.equal(general.modelOverrides, undefined);

    const own = read({
        compaction: { modelOverrides: { "local/compact": { reserveTokens: 9_000 } } },
    });

    assert.equal(own.modelOverrides?.["local/compact"]?.reserveTokens, 9_000);
    assert.equal(own.modelOverrides?.["local/compact"]?.keepRecentTokens, 123);

    // The default profile keeps summaryReserve(model).
    const defaultRead = compactionReader(
        SettingsManager.inMemory({}),
        () => {},
        () => [served],
        () => () => DEFAULT_PROFILE,
    )();

    assert.equal(
        defaultRead.modelOverrides?.["local/compact"]?.reserveTokens,
        summaryReserve(served),
    );
    assert.equal(defaultRead.modelOverrides?.["local/compact"]?.keepRecentTokens, undefined);
});

test("the profiles CLI prints the selected profile, source, reason, facts and warnings", () => {
    const dir = freshDir();
    const cli = fileURLToPath(new URL("../src/server/profiles/cli.ts", import.meta.url));

    writeJson(join(dir, "profiles", "table.json"), {
        models: { "faux/cli": { profile: "qwen4-dense" } },
    });
    writeFileSync(join(dir, "profiles", "broken.json"), "[");
    const output = execFileSync(
        process.execPath,
        [
            cli,
            "--data-dir",
            dir,
            "--agent-dir",
            join(dir, "agent"),
            "--model",
            "faux/cli",
            "--context-window",
            "262144",
        ],
        { encoding: "utf8" },
    );
    const report = JSON.parse(output) as {
        profile: string;
        source: string;
        reason: string;
        facts: { contextWindow: number; sources: Record<string, string> };
        settings: Profile;
        warnings: string[];
    };

    assert.equal(report.profile, "qwen4-dense");
    assert.equal(report.source, "override");
    assert.match(report.reason, /model override for faux\/cli/);
    assert.equal(report.facts.contextWindow, 262_144);
    assert.equal(report.facts.sources.contextWindow, "option");
    assert.equal(report.settings.read.limit, 400);
    assert.match(report.warnings.join("\n"), /broken\.json/);
});
