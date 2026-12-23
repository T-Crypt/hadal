// Harness config: strict YAML subset, schema validation with clear errors and safe defaults, canonical round trip,
// on-next-use reload and watching, exporters per target (with filters/substitutions/env masking), roles and skills
// manifests, and legacy mcp-servers.json import.
import assert from "node:assert/strict";
import {
    chmodSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { legacyMcpToConfig } from "../src/server/harness/legacy.ts";
import {
    currentPlatform,
    configToJson,
    effectivePermissions,
    hadalMcpEntries,
    renderMcpTarget,
    renderRoles,
    renderSkillsManifest,
    substitute,
    type RenderOptions,
} from "../src/server/harness/render.ts";
import {
    formatHarnessYaml,
    validateHarnessConfig,
    type HarnessConfig,
} from "../src/server/harness/schema.ts";
import {
    decodeHarnessText,
    HarnessConfigStore,
    watchHarnessConfig,
} from "../src/server/harness/store.ts";
import { YamlError, parseYaml } from "../src/server/harness/yaml.ts";

const root = mkdtempSync(join(tmpdir(), "hadal-harness-"));

after(() => {
    rmSync(root, { recursive: true, force: true });
});

let count = 0;

function tempDir(label: string): string {
    const dir = join(root, `${label}-${String(++count)}`);

    mkdirSync(dir, { recursive: true });

    return dir;
}

function sampleRaw(): Record<string, unknown> {
    return {
        schema_version: 1,
        metadata: {
            name: "Homelab staff",
            source: "homelab",
            revision: "abc123",
            generator: "harness_bridge.py",
        },
        defaults: { model: "agent", provider: "llama-swap", thinking: "medium" },
        policies: {
            permissions: { edit: "deny" },
            harnesses: { claude: { edit: "allow", shell: { deny: ["*rm -rf*"] } } },
        },
        roles: {
            router: {
                description: "Front door: classifies and routes.",
                body: "You are the router.\n\n## Rules\n- Never edits.\n",
                model: "agent",
                thinking: "high",
                tools: { omp: ["read", "bash", "task"], claude: ["Read", "Bash"] },
                skills: ["code-review", "repo-work"],
                autoload: ["unslop"],
                spawns: ["plan", "coder"],
            },
            lane: {
                description: "Free cloud lane.",
                only: ["opencode"],
                permissions: {
                    edit: "deny",
                    shell: { allow: ["*"], deny: ["*git push*"] },
                    external_directory: "deny",
                },
            },
        },
        skills: {
            "code-review": {
                source: "{repo}/harnesses/agents/skills/code-review",
                trust: "trusted",
                scope: "global",
            },
            unslop: {
                source: "~/.agents/skills/unslop",
                trust: "project",
                scope: "role",
                description: "Plain writing.",
            },
            "repo-work": { source: "{repo}/skills/repo-work", disabled_in: ["codex"] },
        },
        mcp_servers: {
            ome: {
                command: {
                    linux: "/home/tcrypt/homelab/harnesses/agents/ome-mcp-full",
                    windows: "C:/Program Files/nodejs/node.exe",
                },
                args: {
                    linux: ["{harness}"],
                    windows: ["C:/npm/oh-my-epiq/mcp.js", "{harness}"],
                },
                timeout: 60,
                platforms: ["linux", "windows"],
                description: "Issue board.",
            },
            lab: {
                command: "{python}",
                args: ["{repo}/scripts/lab/lab_mcp.py"],
                project: "homelab",
            },
            research: {
                command: "python3",
                args: ["/data/research/mcp.py"],
                platforms: ["linux"],
                requires: "~/research-missing-file",
            },
            remote: {
                url: "https://example.test/mcp",
                headers: { Authorization: { env: "HADAL_TEST_TOKEN" } },
                env: { TOKEN: "${HADAL_TEST_SECRET}" },
                disabled_in: ["claude", "codex"],
            },
            off: { command: "true", disabled: true },
        },
        retired_servers: { epiq: "renamed to ome" },
    };
}

function sampleConfig(): HarnessConfig {
    const result = validateHarnessConfig(sampleRaw(), "sample");

    assert.deepEqual(result.errors, []);
    assert.ok(result.config);

    return result.config;
}

const secret = "supersecret-value-9f2a";
const token = "token-value-7c1b";

function renderEnv(): NodeJS.ProcessEnv {
    return { HADAL_TEST_SECRET: secret, HADAL_TEST_TOKEN: token };
}

function baseOptions(overrides: Partial<RenderOptions> = {}): RenderOptions {
    return {
        harness: "pi",
        platform: "linux",
        env: renderEnv(),
        repo: "/repo/homelab",
        python: "/usr/bin/python3",
        ...overrides,
    };
}

// ─── YAML parser ────────────────────────────────────────────────────────

test("the YAML subset reads block mappings, sequences (including zero-indented), flow values, quotes and block scalars", () => {
    const doc = parseYaml(`# comment
name: "hello" # trailing comment
single: 'it''s fine'
url: http://example.test/a#frag
list:
- plain
- 3
- true
- null
- [a, "b, c", 4]
nested:
  inner:
    key: value
    flow: {env: TOKEN, n: 2}
block: |
  first line
  second line

folded: >-
  one
  two

  three
empty: {}
emptyList: []
quoted: "line\\nbreak: colon"
apostrophe: trevin's own
`);

    assert.deepEqual(doc, {
        name: "hello",
        single: "it's fine",
        url: "http://example.test/a#frag",
        list: ["plain", 3, true, null, ["a", "b, c", 4]],
        nested: { inner: { key: "value", flow: { env: "TOKEN", n: 2 } } },
        block: "first line\nsecond line\n",
        folded: "one two\nthree",
        empty: {},
        emptyList: [],
        quoted: "line\nbreak: colon",
        apostrophe: "trevin's own",
    });
});

test("the YAML subset keeps line numbers for strict errors", () => {
    const cases: Array<[string, RegExp, number]> = [
        ["key:\n\tchild: x\n", /line 2: tabs are not allowed/, 2],
        ["a: 1\na: 2\n", /line 2: duplicate key "a"/, 2],
        ["a: &anchor x\n", /line 1: anchors/, 1],
        ["a: *alias\n", /line 1: anchors/, 1],
        ["a: !tag x\n", /line 1: anchors/, 1],
        ["a: b: c\n", /line 1: a plain value cannot contain ': '/, 1],
        ["a: 'unterminated\n", /line 1: unterminated single-quoted/, 1],
        ['a: "bad\\q"\n', /line 1: invalid double-quoted/, 1],
        ["a: [1, 2\nb: 3\n", /line 1: expected ',' or ']'/, 1],
        ["a: 1\n---\nb: 2\n", /line 2: document markers/, 2],
        ["a: 1\n  b: 2\n", /line 2: unexpected indentation|unexpected content/, 2],
        ["a: [1,]\n", /line 1: a flow sequence cannot end with a comma/, 1],
        ["first line\n", /line 1: expected 'key: value'/, 1],
    ];

    for (const [text, pattern, line] of cases) {
        let error: unknown;

        try {
            parseYaml(text);
        } catch (caught) {
            error = caught;
        }

        assert.ok(error instanceof YamlError, `${JSON.stringify(text)} threw ${String(error)}`);
        assert.equal(error.line, line);
        assert.match(error.message, pattern);
    }
});

// ─── Schema validation ───────────────────────────────────────────────────

test("validation applies safe defaults and normalizes permissions, tools and env references", () => {
    const config = sampleConfig();

    assert.equal(config.schema_version, 1);
    assert.equal(config.roles.router!.provider, "llama-swap");
    assert.equal(config.roles.router!.thinking, "high");
    assert.deepEqual(config.roles.router!.disabled_in, []);
    assert.equal(config.roles.router!.model, "agent");
    // lane has no model or thinking: thinking defaults, model stays undefined (no defaults.model for it? defaults apply)
    assert.equal(config.roles.lane!.thinking, "medium");
    assert.equal(config.roles.lane!.model, "agent", "defaults.model fills a missing role model");
    assert.equal(config.roles.lane!.body, "");
    assert.deepEqual(config.roles.lane!.permissions, {
        edit: "deny",
        shell: { allow: ["*"], deny: ["*git push*"] },
        external_directory: "deny",
    });
    assert.equal(config.skills["repo-work"]!.trust, "trusted");
    assert.equal(config.skills["repo-work"]!.scope, "global");
    assert.deepEqual(config.skills["repo-work"]!.disabled_in, ["codex"]);
    assert.deepEqual(config.mcp_servers.remote!.env, { TOKEN: { env: "HADAL_TEST_SECRET" } });
    assert.deepEqual(config.mcp_servers.remote!.headers, {
        Authorization: { env: "HADAL_TEST_TOKEN" },
    });
    assert.equal(config.mcp_servers.off!.disabled, true);
    assert.deepEqual(config.mcp_servers.ome!.platforms, ["linux", "windows"]);
});

test("validation reports every schema problem with its path and refuses inline secrets", () => {
    const raw = sampleRaw() as Record<string, unknown>;
    const roles = raw.roles as Record<string, Record<string, unknown>>;
    const mcp = raw.mcp_servers as Record<string, Record<string, unknown>>;

    raw.extra = true;
    raw.schema_version = 2;
    roles.router!.thinking = "extreme";
    roles.router!.bogus = 1;
    roles.router!.skills = ["missing-skill"];
    roles.lane!.permissions = { edit: "maybe", shell: { deny: "not-a-list" } };
    mcp.remote!.url = "ftp://bad";
    mcp.remote!.args = ["x"];
    mcp.remote!.env = { TOKEN: "literal-secret-value" };
    mcp.remote!.headers = { Authorization: "Bearer literal-token" };
    mcp.lab!.platforms = ["solaris"];
    mcp.off!.timeout = -1;
    mcp.off!.disabled_in = ["bad harness name"];
    mcp.off!.command = undefined;
    delete mcp.off!.url;

    const result = validateHarnessConfig(raw, "harness.yaml");

    assert.equal(result.config, undefined);
    const joined = result.errors.join("\n");

    assert.match(joined, /harness\.yaml\.extra: unknown field/);
    assert.match(joined, /schema_version: must be 1/);
    assert.match(joined, /roles\.router\.thinking: must be one of/);
    assert.match(joined, /roles\.router\.bogus: unknown field/);
    assert.match(joined, /roles\.router\.skills\[0\]: unknown skill "missing-skill"/);
    assert.match(joined, /roles\.lane\.permissions\.edit: must be allow or deny/);
    assert.match(joined, /roles\.lane\.permissions\.shell\.deny: must be a list of strings/);
    assert.match(joined, /mcp_servers\.remote\.url: must be an http/);
    assert.match(joined, /mcp_servers\.remote\.args: args go with command, not url/);
    assert.match(joined, /mcp_servers\.remote\.env\.TOKEN: inline values are not allowed/);
    assert.match(
        joined,
        /mcp_servers\.remote\.headers\.Authorization: inline values are not allowed/,
    );
    assert.match(joined, /mcp_servers\.lab\.platforms\[0\]: platform must be/);
    assert.match(joined, /mcp_servers\.off\.timeout: must be a number/);
    assert.match(
        joined,
        /mcp_servers\.off\.disabled_in\[0\]: "bad harness name" is not a harness name/,
    );
    assert.match(joined, /mcp_servers\.off: give exactly one of command or url/);
    assert.ok(!joined.includes("literal-secret-value"));
    assert.ok(!joined.includes("literal-token"));

    // JSON input cannot smuggle literals either.
    const other = sampleRaw() as Record<string, unknown>;

    (other.mcp_servers as Record<string, Record<string, unknown>>).x = {
        command: "x",
        env: { KEY: { env: "not a var" } },
    };
    const checked = validateHarnessConfig(other, "other");

    assert.match(
        checked.errors.join("\n"),
        /mcp_servers\.x\.env\.KEY: "not a var" is not a variable name/,
    );
});

test("validation catches non-mapping roots and missing required fields", () => {
    assert.match(validateHarnessConfig([], "x").errors[0]!, /x: the top level must be a mapping/);
    assert.match(validateHarnessConfig({}, "x").errors.join("\n"), /schema_version/);

    const missing = validateHarnessConfig(
        { schema_version: 1, roles: { empty: {} }, mcp_servers: { a: { command: "" } } },
        "x",
    );

    assert.match(missing.errors.join("\n"), /roles\.empty\.description: this field is required/);
    assert.match(missing.errors.join("\n"), /mcp_servers\.a\.command: must be a non-empty string/);
});

// ─── Round trip ──────────────────────────────────────────────────────────

test("canonical YAML and JSON round trip keep every field and never write env values", () => {
    const config = sampleConfig();
    const yaml = formatHarnessYaml(config);

    assert.ok(!yaml.includes(secret), "formatted YAML has no env value");
    const parsed = decodeHarnessText(yaml, "harness.yaml");

    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(parsed.config, config);

    const fromJson = decodeHarnessText(configToJson(config), "harness.json");

    assert.deepEqual(fromJson.errors, []);
    assert.deepEqual(fromJson.config, config);

    // Multi-line body uses a block scalar and survives.
    assert.match(yaml, /body: \|-|body: \|/);
    assert.match(yaml, /TOKEN: \{env: HADAL_TEST_SECRET\}/);
    assert.ok(parsed.config!.roles.router!.body.endsWith("\n"));

    // Formatting twice is stable.
    assert.equal(formatHarnessYaml(parsed.config!), yaml);
});

// ─── Store and watcher ───────────────────────────────────────────────────

test("the store loads on first use, reloads on next use after a change, and treats invalid or missing files safely", () => {
    const dir = tempDir("store");
    const file = join(dir, "harness.yaml");
    const store = new HarnessConfigStore({ dataDir: dir });

    assert.equal(store.snapshot().exists, false);
    assert.equal(store.snapshot().config, undefined);

    const first = formatHarnessYaml(sampleConfig());

    writeFileSync(file, first);
    const loaded = store.snapshot();

    assert.equal(loaded.exists, true);
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.config!.roles.router!.model, "agent");

    // A changed file with a different size is read again on next use.
    const raw = sampleRaw() as Record<string, unknown>;

    (raw.roles as Record<string, Record<string, unknown>>).router!.model = "writer-model";

    const second = formatHarnessYaml(validateHarnessConfig(raw, "x").config!);

    writeFileSync(file, second);
    const reloaded = store.snapshot();

    assert.equal(reloaded.config!.roles.router!.model, "writer-model");

    // Broken YAML gives errors and no config, not an exception.
    writeFileSync(file, "schema_version: 1\nroles: [\n");
    const broken = store.snapshot();

    assert.equal(broken.exists, true);
    assert.equal(broken.config, undefined);
    assert.match(broken.errors.join("\n"), /harness\.yaml: line/);

    // A same-size invalid edit still reloads when the timestamp moves.
    writeFileSync(file, "schema_version: 1\nroles: {}\n");
    const beforeStamp = store.snapshot();

    assert.ok(beforeStamp.config);

    writeFileSync(file, "schema_version: 1\nroles: {x}\n");
    const later = new Date(Date.now() + 2000);

    utimesSync(file, later, later);
    const afterStamp = store.snapshot();

    assert.equal(afterStamp.config, undefined);
    assert.match(afterStamp.errors.join("\n"), /expected ':' after a flow map key/);

    rmSync(file);
    const gone = store.snapshot();

    assert.equal(gone.exists, false);
    assert.equal(gone.config, undefined);
});

test("the watcher reports harness.yaml changes and ignores other files", async () => {
    const dir = tempDir("watch");
    let calls = 0;
    let resolveCall: (() => void) | undefined;
    const changed = new Promise<void>((resolve) => {
        resolveCall = resolve;
    });
    const close = watchHarnessConfig(
        dir,
        () => {
            calls++;
            resolveCall?.();
        },
        { debounceMs: 20 },
    );

    try {
        writeFileSync(join(dir, "other.txt"), "not ours");
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.equal(calls, 0);
        writeFileSync(join(dir, "harness.yaml"), formatHarnessYaml(sampleConfig()));
        await Promise.race([
            changed,
            new Promise<never>((_, reject) =>
                setTimeout(() => reject(new Error("watch did not fire")), 3000),
            ),
        ]);
        assert.ok(calls >= 1);
    } finally {
        close();
    }
});

// ─── MCP export targets ──────────────────────────────────────────────────

test("MCP targets render the right shapes and respect platforms, requires, project, disabled_in and substitutions", () => {
    const config = sampleConfig();
    const pi = renderMcpTarget(config, "pi", baseOptions());

    assert.deepEqual(pi.warnings, []);
    assert.equal(pi.files[0]!.name, "pi.json");
    const piDoc = JSON.parse(pi.files[0]!.content) as { mcpServers: Record<string, unknown> };

    assert.deepEqual(piDoc, {
        mcpServers: {
            ome: {
                command: "/home/tcrypt/homelab/harnesses/agents/ome-mcp-full",
                args: ["pi"],
                timeout: 60,
            },
            remote: {
                url: "https://example.test/mcp",
                env: { TOKEN: secret },
                headers: { Authorization: token },
            },
        },
    });

    const hadal = renderMcpTarget(config, "hadal", baseOptions({ harness: "hadal" }));
    const hadalDoc = JSON.parse(hadal.files[0]!.content) as {
        mcpServers: Record<string, Record<string, unknown>>;
    };

    assert.equal(hadal.files[0]!.name, "mcp-servers.json");
    assert.equal(hadalDoc.mcpServers.ome!.description, "Issue board.");
    assert.equal(hadalDoc.mcpServers.remote!.enabled, undefined);
    assert.equal(
        hadalDoc.mcpServers.research,
        undefined,
        "missing requires path filters the server",
    );
    assert.equal(hadalDoc.mcpServers.lab, undefined, "project server not in the global file");
    assert.equal(hadalDoc.mcpServers.off, undefined, "disabled servers are omitted");

    // Project view renders only project-scoped servers.
    const project = renderMcpTarget(
        config,
        "opencode",
        baseOptions({ harness: "opencode", project: "homelab" }),
    );
    const projectDoc = JSON.parse(project.files[0]!.content) as {
        mcp: Record<string, Record<string, unknown>>;
    };

    assert.deepEqual(projectDoc.mcp, {
        lab: {
            type: "local",
            command: ["/usr/bin/python3", "/repo/homelab/scripts/lab/lab_mcp.py"],
            enabled: true,
        },
    });

    // Windows picks the per-OS command and args; the linux-only server is gone.
    const windows = renderMcpTarget(
        config,
        "omp",
        baseOptions({ harness: "omp", platform: "windows" }),
    );
    const winDoc = JSON.parse(windows.files[0]!.content) as {
        mcpServers: Record<string, { command?: string; args?: string[]; enabled?: boolean }>;
    };

    assert.equal(winDoc.mcpServers.ome!.command, "C:/Program Files/nodejs/node.exe");
    assert.deepEqual(winDoc.mcpServers.ome!.args, ["C:/npm/oh-my-epiq/mcp.js", "omp"]);
    assert.equal(winDoc.mcpServers.research, undefined);
    assert.equal((winDoc.mcpServers.remote as { enabled?: boolean }).enabled, undefined);

    // Claude sees disabled_in: claude, but the server keeps its entry disabled.
    const claude = renderMcpTarget(config, "claude", baseOptions({ harness: "claude" }));
    const claudeDoc = JSON.parse(claude.files[0]!.content) as {
        mcpServers: Record<string, { enabled?: boolean; command?: string; args?: string[] }>;
    };

    assert.equal(claudeDoc.mcpServers.remote!.enabled, false);
    assert.equal(
        claudeDoc.mcpServers.ome!.command,
        "/home/tcrypt/homelab/harnesses/agents/ome-mcp-full",
    );

    // OpenCode uses its mcp map.
    const opencode = renderMcpTarget(config, "opencode", baseOptions({ harness: "opencode" }));
    const openDoc = JSON.parse(opencode.files[0]!.content) as {
        $schema: string;
        mcp: Record<string, Record<string, unknown>>;
    };

    assert.equal(openDoc.$schema, "https://opencode.ai/config.json");
    assert.deepEqual(openDoc.mcp.ome, {
        type: "local",
        command: ["/home/tcrypt/homelab/harnesses/agents/ome-mcp-full", "opencode"],
        enabled: true,
    });
    assert.equal(openDoc.mcp.remote!.type, "remote");
    assert.equal(openDoc.mcp.remote!.url, "https://example.test/mcp");

    // Empryo uses a list; remote gets transport http.
    const empryo = renderMcpTarget(config, "empryo", baseOptions({ harness: "empryo" }));
    const empDoc = JSON.parse(empryo.files[0]!.content) as {
        mcpServers: Array<{ name: string; transport?: string }>;
    };

    assert.deepEqual(empDoc.mcpServers.map((entry) => entry.name).sort(), ["ome", "remote"]);
    assert.equal(empDoc.mcpServers.find((entry) => entry.name === "remote")!.transport, "http");

    // Codex is TOML with a table per server.
    const codex = renderMcpTarget(config, "codex", baseOptions({ harness: "codex" }));

    assert.match(codex.files[0]!.content, /\[mcp_servers\.ome\]/);
    assert.match(
        codex.files[0]!.content,
        /command = "\/home\/tcrypt\/homelab\/harnesses\/agents\/ome-mcp-full"/,
    );
    assert.match(codex.files[0]!.content, /args = \["codex"\]/);
    assert.match(codex.files[0]!.content, /\[mcp_servers\.remote\]/);
    assert.match(codex.files[0]!.content, /url = "https:\/\/example\.test\/mcp"/);
    assert.match(codex.files[0]!.content, /env = \{ TOKEN = "supersecret-value-9f2a" \}/);
    assert.match(codex.files[0]!.content, /enabled = false/);
});

test("a server whose requires path exists stays, and env refs mask in previews and skip when unset", () => {
    const dir = tempDir("requires");
    const needed = join(dir, "present.py");

    writeFileSync(needed, "");
    const raw = sampleRaw() as Record<string, unknown>;
    const servers = raw.mcp_servers as Record<string, Record<string, unknown>>;

    servers.research!.requires = needed;
    const result = validateHarnessConfig(raw, "x");

    assert.ok(result.config);
    const present = renderMcpTarget(result.config!, "pi", baseOptions());
    const doc = JSON.parse(present.files[0]!.content) as { mcpServers: Record<string, unknown> };

    assert.ok(doc.mcpServers.research);

    // Masked preview keeps references and never contains values.
    const masked = renderMcpTarget(result.config!, "pi", baseOptions({ resolveEnv: false }));
    const preview = extraEnv(result, masked.files[0]!.content);

    assert.ok(preview.includes("${HADAL_TEST_SECRET}"));
    assert.ok(preview.includes("${HADAL_TEST_TOKEN}"));
    assert.ok(!preview.includes(secret));
    assert.ok(!preview.includes(token));

    // Missing env variable: skip the server, warn with the name only.
    const missing = renderMcpTarget(correct(result.config!), "pi", baseOptions({ env: {} }));

    assert.ok(missing.warnings.some((line) => line.includes("HADAL_TEST_SECRET")));
    assert.ok(!missing.warnings.join("\n").includes(secret));
    const missingDoc = JSON.parse(missing.files[0]!.content) as {
        mcpServers: Record<string, unknown>;
    };

    assert.equal(missingDoc.mcpServers.remote, undefined);
    assert.ok(missingDoc.mcpServers.ome);

    // {harness} substitution and unknown tokens.
    assert.equal(
        substitute("{python} {repo} {harness}", baseOptions()),
        "/usr/bin/python3 /repo/homelab pi",
    );
    assert.equal(currentPlatform("win32"), "windows");
    assert.equal(currentPlatform("linux"), "linux");
    assert.equal(currentPlatform("darwin"), "darwin");
});

function extraEnv(result: ReturnType<typeof validateHarnessConfig>, text: string): string {
    assert.ok(result.config);

    return text;
}

function correct(config: HarnessConfig | undefined): HarnessConfig {
    assert.ok(config);

    return config;
}

test("hadalMcpEntries resolves env in memory for HADAL's MCP runtime and keeps warnings secret-free", () => {
    const config = sampleConfig();
    const result = hadalMcpEntries(config, baseOptions({ harness: "hadal" }));

    assert.equal(
        result.entries.remote!.env && (result.entries.remote!.env as Record<string, string>).TOKEN,
        secret,
    );
    assert.equal(result.entries.ome!.args && (result.entries.ome!.args as string[])[0], "hadal");

    const missing = hadalMcpEntries(config, baseOptions({ harness: "hadal", env: {} }));

    assert.equal(missing.entries.remote, undefined);
    assert.ok(missing.warnings.join("\n").includes("HADAL_TEST_SECRET"));
    assert.ok(!missing.warnings.join("\n").includes(secret));
});

// ─── Roles and skills ────────────────────────────────────────────────────

test("role Markdown targets filter by only/disabled_in, add target tools and skill notes, and inline autoload skills", () => {
    const skillsDir = tempDir("skills");

    mkdirSync(join(skillsDir, "unslop"), { recursive: true });
    writeFileSync(join(skillsDir, "unslop", "SKILL.md"), "# Unslop\n\nPlain words.\n");
    mkdirSync(join(skillsDir, "code-review"), { recursive: true });
    writeFileSync(join(skillsDir, "code-review", "SKILL.md"), "# Code review\n");
    mkdirSync(join(skillsDir, "repo-work"), { recursive: true });
    writeFileSync(join(skillsDir, "repo-work", "SKILL.md"), "# Repo work\n");

    const config = sampleConfig();
    const options = baseOptions({ harness: "omp", skillsDir });

    const omp = renderRoles(config, "omp", options);
    const names = omp.files.map((file) => file.name);

    assert.deepEqual(names, ["router.md"], "only: opencode keeps the lane out of OMP");
    const router = omp.files.find((file) => file.name === "router.md")!.content;

    assert.match(router, /^---\nname: router\ndescription: "Front door: classifies and routes\."/);
    assert.match(router, /tools:\n  - read\n  - bash\n  - task\n  - yield/);
    assert.match(router, /model:\n  - llama-swap\/agent/);
    assert.match(router, /thinkingLevel: high/);
    assert.match(router, /spawns:\n  - plan\n  - coder/);
    assert.match(router, /autoloadSkills:\n  - unslop/);
    assert.match(router, /You are the router\./);
    assert.match(router, /## Skills on demand/);
    assert.ok(router.includes(`${skillsDir}/code-review/SKILL.md`));

    const claude = renderRoles(config, "claude", options);
    const claudeNames = claude.files.map((file) => file.name);

    assert.deepEqual(claudeNames, ["router.md"]);
    const claudeRouter = claude.files.find((file) => file.name === "router.md")!.content;

    assert.match(claudeRouter, /tools: "Read, Bash"/);
    assert.match(claudeRouter, /model: agent/);
    assert.match(claudeRouter, /unslop\/SKILL\.md/);

    const pi = renderRoles(config, "pi", options);
    const piRouter = pi.files.find((file) => file.name === "router.md")!.content;

    assert.match(piRouter, /description: "Front door: classifies and routes\."/);
    assert.match(piRouter, /model: llama-swap\/agent/);
    assert.match(piRouter, /thinking: high/);
    assert.match(piRouter, /tools: "read, bash"/);
    assert.match(piRouter, /## Skill \(always on\): unslop/);
    assert.match(piRouter, /Plain words\./);
    assert.deepEqual(pi.warnings, []);

    // A role disabled for claude is absent there but present for pi; only:opencode is excluded from omp/claude/pi.
    const raw = sampleRaw() as Record<string, unknown>;

    (raw.roles as Record<string, Record<string, unknown>>).router!.disabled_in = ["claude"];
    const filtered = validateHarnessConfig(raw, "x").config!;

    assert.deepEqual(
        renderRoles(filtered, "claude", options).files.map((file) => file.name),
        [],
    );
    assert.ok(renderRoles(filtered, "pi", options).files.some((file) => file.name === "router.md"));
    assert.ok(!renderRoles(filtered, "omp", options).files.some((file) => file.name === "lane.md"));

    // --role selects one file.
    const one = renderRoles(config, "omp", { ...options, role: "router" });

    assert.equal(one.files.length, 1);
    assert.equal(one.files[0]!.name, "router.md");

    // Missing autoload skill warns without failing.
    const warn = renderRoles(config, "pi", { ...options, skillsDir: join(skillsDir, "missing") });

    assert.ok(warn.warnings.some((line) => line.includes('"unslop"')));
});

test("policies and role permissions merge in order and render OpenCode permission rules", () => {
    const config = sampleConfig();

    assert.deepEqual(effectivePermissions(config, config.roles.lane!, "opencode"), {
        edit: "deny",
        shell: { allow: ["*"], deny: ["*git push*"] },
        external_directory: "deny",
    });
    assert.deepEqual(effectivePermissions(config, config.roles.router!, "omp"), { edit: "deny" });
    assert.deepEqual(effectivePermissions(config, config.roles.router!, "claude"), {
        edit: "allow",
        shell: { deny: ["*rm -rf*"] },
    });

    const files = renderRoles(config, "opencode", baseOptions({ harness: "opencode" })).files;
    const lane = files.find((file) => file.name === "lane.md")!.content;
    const router = files.find((file) => file.name === "router.md")!.content;

    assert.match(lane, /^---\ndescription: Free cloud lane\.\nmode: primary\npermissions:/);
    assert.match(
        lane,
        /  - action: shell\n    resource: "\*"\n    effect: allow\n  - action: shell\n    resource: "\*git push\*"\n    effect: deny\n  - action: external_directory\n    resource: "\*"\n    effect: deny\n  - action: edit\n    resource: "\*"\n    effect: deny/,
    );
    assert.match(router, /  - action: edit\n    resource: "\*"\n    effect: deny/);
});

test("the skills manifest lists sources, trust, scope and fills {repo}", () => {
    const config = sampleConfig();
    const result = renderSkillsManifest(config, baseOptions({ harness: "skills" }));
    const doc = JSON.parse(result.files[0]!.content) as {
        schema_version: number;
        skills: Array<Record<string, unknown>>;
        retired_servers: Record<string, string>;
    };

    assert.equal(doc.schema_version, 1);
    assert.deepEqual(doc.retired_servers, { epiq: "renamed to ome" });
    assert.deepEqual(doc.skills, [
        {
            name: "code-review",
            source: "/repo/homelab/harnesses/agents/skills/code-review",
            trust: "trusted",
            scope: "global",
            disabled_in: [],
        },
        {
            name: "repo-work",
            source: "/repo/homelab/skills/repo-work",
            trust: "trusted",
            scope: "global",
            disabled_in: ["codex"],
        },
        {
            name: "unslop",
            source: "~/.agents/skills/unslop",
            trust: "project",
            scope: "role",
            disabled_in: [],
            description: "Plain writing.",
        },
    ]);
});

// ─── Legacy MCP import ───────────────────────────────────────────────────

test("legacy mcp-servers.json converts to canonical config, preserves a base, and refuses inline secrets without echoing them", () => {
    const legacy = {
        _comment: "ignored",
        servers: {
            ome: {
                command: { linux: "/bin/ome", windows: "node.exe" },
                args: { linux: ["{harness}"], windows: ["mcp.js", "{harness}"] },
                why: "Issue board.",
            },
            lab: {
                command: "{python}",
                args: ["{repo}/scripts/lab/lab_mcp.py"],
                project: "homelab",
                timeout: 0,
            },
            research: {
                command: "python3",
                platforms: ["linux"],
                requires: "/data/research/mcp.py",
            },
            disabled: { command: "x", enabled: false },
        },
        retired: { epiq: "renamed to ome" },
    };
    const base = sampleConfig();
    const converted = legacyMcpToConfig(legacy, "mcp-servers.json", base);

    assert.deepEqual(converted.errors, []);
    const config = converted.config!;

    assert.deepEqual(Object.keys(config.mcp_servers).sort(), [
        "disabled",
        "lab",
        "ome",
        "research",
    ]);
    assert.equal(config.mcp_servers.ome!.description, "Issue board.");
    assert.deepEqual(config.mcp_servers.ome!.args, {
        linux: ["{harness}"],
        windows: ["mcp.js", "{harness}"],
    });
    assert.equal(config.mcp_servers.disabled!.disabled, true);
    assert.deepEqual(config.retired_servers, { epiq: "renamed to ome" });
    assert.equal(config.roles.router!.description, base.roles.router!.description);
    assert.ok(config.skills["code-review"]);

    const bad = legacyMcpToConfig(
        {
            servers: {
                leak: {
                    command: "x",
                    env: { TOKEN: "must-not-appear-in-errors" },
                    headers: { Authorization: "Bearer another-secret" },
                },
            },
        },
        "mcp-servers.json",
    );

    assert.equal(bad.config, undefined);
    assert.match(
        bad.errors.join("\n"),
        /mcp_servers\.leak\.env\.TOKEN: inline values are not allowed/,
    );
    assert.match(
        bad.errors.join("\n"),
        /mcp_servers\.leak\.headers\.Authorization: inline values are not allowed/,
    );
    assert.ok(!bad.errors.join("\n").includes("must-not-appear-in-errors"));
    assert.ok(!bad.errors.join("\n").includes("another-secret"));

    const shaped = legacyMcpToConfig({ nope: true }, "mcp-servers.json");

    assert.match(shaped.errors[0]!, /needs a "servers" or "mcpServers" object/);

    const hadalStyle = legacyMcpToConfig(
        { mcpServers: { fake: { command: "/bin/fake", args: [], env: { KEY: "${KEY}" } } } },
        "hadal.json",
    );

    assert.deepEqual(hadalStyle.errors, []);
    assert.deepEqual(hadalStyle.config!.mcp_servers.fake!.env, { KEY: { env: "KEY" } });
    assert.match(formatHarnessYaml(hadalStyle.config!), /KEY: \{env: KEY\}/);

    // chmod import to keep the test file's write helpers exercised in a temp folder.
    const dir = tempDir("legacy-read");
    const file = join(dir, "legacy.json");

    writeFileSync(file, JSON.stringify(legacy));
    chmodSync(file, 0o600);
    assert.ok(readFileSync(file, "utf8").includes("ome"));
});
