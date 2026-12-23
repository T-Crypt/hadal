// `hadal harness` CLI: init, validate, show, import and export, JSON output, file modes, and no secret values on
// stdout or stderr. Every write lands in a temporary fixture folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { formatHarnessYaml, validateHarnessConfig } from "../src/server/harness/schema.ts";

const root = mkdtempSync(join(tmpdir(), "hadal-harness-cli-"));
const bin = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));
const secret = "cli-secret-value-5d1e";
const token = "cli-token-value-8a2f";

after(() => {
    rmSync(root, { recursive: true, force: true });
});

let count = 0;

function tempDir(label: string): string {
    const dir = join(root, `${label}-${String(++count)}`);

    mkdirSync(dir, { recursive: true });

    return dir;
}

function fixtureConfig(): string {
    const raw = {
        schema_version: 1,
        metadata: { name: "CLI fixture", source: "test" },
        defaults: { model: "agent", thinking: "medium" },
        roles: {
            router: {
                description: "Routes work.",
                body: "You are the router.\n\nDo not edit.\n",
                model: "agent",
                provider: "llama-swap",
                thinking: "high",
                tools: { omp: ["read", "bash", "task"], claude: ["Read", "Bash"] },
                skills: ["unslop"],
                autoload: ["unslop"],
                spawns: ["helper"],
            },
            helper: {
                description: "Executes one bounded brief.",
                body: "You are the helper.\n",
                model: "coder",
                thinking: "low",
                tools: { omp: ["read", "edit"] },
                skills: [],
                autoload: [],
                spawns: [],
            },
        },
        skills: { unslop: { source: "{repo}/skills/unslop" } },
        mcp_servers: {
            ome: {
                command: { linux: "/bin/ome-mcp", windows: "C:/node.exe" },
                args: { linux: ["{harness}"], windows: ["ome.js", "{harness}"] },
                timeout: 30,
                description: "Issue board.",
            },
            lab: {
                command: "{python}",
                args: ["{repo}/scripts/lab/lab_mcp.py"],
                project: "homelab",
            },
            remote: {
                url: "https://example.test/mcp",
                env: { TOKEN: { env: "HADAL_TEST_SECRET" } },
                headers: { Authorization: { env: "HADAL_TEST_TOKEN" } },
                disabled_in: ["codex"],
            },
        },
    };
    const result = validateHarnessConfig(raw, "fixture");

    assert.deepEqual(result.errors, []);

    return formatHarnessYaml(result.config!);
}

function run(
    args: string[],
    env: Record<string, string> = {},
): {
    status: number | null;
    stdout: string;
    stderr: string;
} {
    const result = spawnSync(process.execPath, [bin, "harness", ...args], {
        encoding: "utf8",
        env: {
            ...process.env,
            HOME: join(root, "home"),
            HADAL_TEST_SECRET: secret,
            HADAL_TEST_TOKEN: token,
            ...env,
        },
        timeout: 20_000,
    });

    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

test("help and init: the starter config is valid and overwrite needs --force", () => {
    const help = run(["--help"]);

    assert.equal(help.status, 0);
    assert.match(help.stdout, /hadal harness <command>/);

    const dir = tempDir("init");

    const first = run(["init", "--data", dir, "--json"]);

    assert.equal(first.status, 0, first.stderr);
    const path = join(dir, "harness.yaml");

    assert.ok(existsSync(path));
    assert.equal(JSON.parse(first.stdout).ok, true);
    assert.match(readFileSync(path, "utf8"), /schema_version: 1/);

    const checked = run(["validate", "--data", dir, "--json"]);

    assert.equal(checked.status, 0);
    assert.equal(JSON.parse(checked.stdout).ok, true);

    const again = run(["init", "--data", dir]);

    assert.equal(again.status, 1);
    assert.match(again.stderr, /already exists/);

    const forced = run(["init", "--data", dir, "--force"]);

    assert.equal(forced.status, 0);
    assert.match(forced.stdout, /wrote/);

    const dry = run(["init", "--data", join(dir, "nested"), "--dry-run", "--json"]);

    assert.equal(dry.status, 0);
    assert.equal(JSON.parse(dry.stdout).written, false);
    assert.ok(!existsSync(join(dir, "nested", "harness.yaml")));
});

test("validate reports strict errors with exit 2 and JSON output", () => {
    const dir = tempDir("validate");
    const bad = join(dir, "bad.yaml");

    writeFileSync(
        bad,
        "schema_version: 1\nroles:\n  router:\n    description: x\n    body: y\n    thinking: extreme\n",
    );

    const plain = run(["validate", "--file", bad]);

    assert.equal(plain.status, 2);
    assert.match(plain.stderr, /roles\.router\.thinking/);

    const json = run(["validate", "--file", bad, "--json"]);

    assert.equal(json.status, 2);
    const parsed = JSON.parse(json.stdout) as { ok: boolean; errors: string[]; warnings: string[] };

    assert.equal(parsed.ok, false);
    assert.ok(parsed.errors.some((line) => line.includes("roles.router.thinking")));
    assert.deepEqual(parsed.warnings, []);

    const missing = run(["validate", "--file", join(dir, "missing.yaml")]);

    assert.notEqual(missing.status, 0);
});

test("show --json prints the normalized config with env references and no secret values", () => {
    const dir = tempDir("show");
    const file = join(dir, "harness.yaml");

    writeFileSync(file, fixtureConfig());
    const result = run(["show", "--file", file, "--json"]);

    assert.equal(result.status, 0, result.stderr);
    const config = JSON.parse(result.stdout) as {
        schema_version: number;
        roles: Record<string, { model?: string }>;
        mcp_servers: Record<string, { env?: Record<string, { env: string }>; command?: unknown }>;
    };

    assert.equal(config.schema_version, 1);
    assert.deepEqual(Object.keys(config.roles).sort(), ["helper", "router"]);
    assert.equal(config.roles.router!.model, "agent");
    assert.deepEqual(config.mcp_servers.remote!.env, { TOKEN: { env: "HADAL_TEST_SECRET" } });
    assert.ok(!result.stdout.includes(secret));
    assert.ok(!result.stdout.includes(token));
    assert.ok(!result.stderr.includes(secret));

    const human = run(["show", "--file", file]);

    assert.equal(human.status, 0);
    assert.match(human.stdout, /roles \(2\): helper, router/);
    assert.match(human.stdout, /MCP servers \(3\): lab, ome, remote/);

    // Reading and validating a file never writes a data folder or anything else under HOME.
    const emptyHome = join(root, "show-home");

    mkdirSync(emptyHome, { recursive: true });
    const readOnly = run(["validate", "--file", file, "--json"], { HOME: emptyHome });

    assert.equal(readOnly.status, 0);
    assert.deepEqual(readdirSync(emptyHome), []);
});

test("export previews mask env values in stdout and JSON, and files resolve them with mode 0600", () => {
    const dir = tempDir("export");
    const file = join(dir, "harness.yaml");

    writeFileSync(file, fixtureConfig());
    const common = [
        "export",
        "--file",
        file,
        "--repo",
        "/repo/homelab",
        "--python",
        "/usr/bin/python3",
        "--platform",
        "linux",
    ];

    // Masked preview to stdout: placeholders, no values.
    const preview = run([...common, "--target", "pi"]);

    assert.equal(preview.status, 0, preview.stderr);
    assert.match(preview.stdout, /\$\{HADAL_TEST_SECRET\}/);
    assert.match(preview.stdout, /\$\{HADAL_TEST_TOKEN\}/);
    assert.ok(!preview.stdout.includes(secret));
    assert.ok(!preview.stdout.includes(token));

    const parsedPreview = JSON.parse(preview.stdout) as {
        mcpServers: Record<string, { command?: string; args?: string[]; enabled?: boolean }>;
    };

    assert.equal(parsedPreview.mcpServers.ome!.command, "/bin/ome-mcp");
    assert.deepEqual(parsedPreview.mcpServers.ome!.args, ["pi"]);
    assert.equal(
        parsedPreview.mcpServers.lab,
        undefined,
        "project server is not in the global file",
    );
    assert.equal(parsedPreview.mcpServers.remote!.enabled, undefined);

    // JSON envelope also masks content.
    const json = run([...common, "--target", "pi", "--json"]);

    assert.equal(json.status, 0, json.stderr);
    const envelope = JSON.parse(json.stdout) as {
        ok: boolean;
        target: string;
        files: Array<{ name: string; content: string }>;
        warnings: string[];
    };

    assert.equal(envelope.ok, true);
    assert.equal(envelope.target, "pi");
    assert.equal(envelope.files[0]!.name, "pi.json");
    assert.match(envelope.files[0]!.content, /\$\{HADAL_TEST_SECRET\}/);
    assert.ok(!json.stdout.includes(secret));
    assert.ok(!json.stderr.includes(secret));

    // Writing a file resolves env for the target and never prints the value.
    const out = join(dir, "pi.json");
    const written = run([...common, "--target", "pi", "--out", out]);

    assert.equal(written.status, 0, written.stderr);
    assert.equal(written.stdout.trim(), `wrote ${out}`);
    assert.ok(!written.stdout.includes(secret));
    assert.ok(!written.stderr.includes(secret));
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const doc = JSON.parse(readFileSync(out, "utf8")) as {
        mcpServers: Record<
            string,
            { env?: Record<string, string>; headers?: Record<string, string> }
        >;
    };

    assert.equal(doc.mcpServers.remote!.env!.TOKEN, secret);
    assert.equal(doc.mcpServers.remote!.headers!.Authorization, token);

    // JSON with --out returns masked content plus the written path, and the file has the real value.
    const out2 = join(dir, "pi-2.json");
    const both = run([...common, "--target", "pi", "--out", out2, "--json"]);

    assert.equal(both.status, 0, both.stderr);
    const bothJson = JSON.parse(both.stdout) as {
        written: string[];
        files: Array<{ content: string }>;
    };

    assert.deepEqual(bothJson.written, [out2]);
    assert.ok(!both.stdout.includes(secret));
    assert.equal(
        (
            JSON.parse(readFileSync(out2, "utf8")) as {
                mcpServers: { remote: { env: { TOKEN: string } } };
            }
        ).mcpServers.remote.env.TOKEN,
        secret,
    );

    // Project-scoped export picks only project servers.
    const project = run([...common, "--target", "opencode", "--project", "homelab"]);

    assert.equal(project.status, 0, project.stderr);
    const projectDoc = JSON.parse(project.stdout) as {
        mcp: Record<string, { command: string[] }>;
    };

    assert.deepEqual(Object.keys(projectDoc.mcp), ["lab"]);
    assert.deepEqual(projectDoc.mcp.lab!.command, [
        "/usr/bin/python3",
        "/repo/homelab/scripts/lab/lab_mcp.py",
    ]);

    // Windows picks the per-OS command.
    const windows = run([...common, "--platform", "windows", "--target", "omp"]);

    assert.equal(windows.status, 0, windows.stderr);
    const winDoc = JSON.parse(windows.stdout) as {
        mcpServers: Record<string, { command?: string; args?: string[] }>;
    };

    assert.equal(winDoc.mcpServers.ome!.command, "C:/node.exe");
    assert.deepEqual(winDoc.mcpServers.ome!.args, ["ome.js", "omp"]);

    // Codex TOML and disabled_in.
    const codex = run([...common, "--target", "codex"]);

    assert.equal(codex.status, 0, codex.stderr);
    assert.match(codex.stdout, /\[mcp_servers\.ome\]/);
    assert.match(codex.stdout, /enabled = false/);

    // dry-run prints the destination and writes nothing.
    const dryPath = join(dir, "dry.json");
    const dry = run([...common, "--target", "pi", "--out", dryPath, "--dry-run"]);

    assert.equal(dry.status, 0);
    assert.match(dry.stdout, /would write/);
    assert.ok(!existsSync(dryPath));
});

test("export role targets, skills manifest and normalized YAML; multi-file role output", () => {
    const dir = tempDir("roles");
    const file = join(dir, "harness.yaml");

    writeFileSync(file, fixtureConfig());
    const common = [
        "export",
        "--file",
        file,
        "--repo",
        "/repo/homelab",
        "--python",
        "/usr/bin/python3",
    ];

    // Single role to stdout.
    const one = run([...common, "--target", "omp-roles", "--role", "router"]);

    assert.equal(one.status, 0, one.stderr);
    assert.match(one.stdout, /^---\nname: router/);
    assert.match(one.stdout, /thinkingLevel: high/);
    assert.match(one.stdout, /\/repo\/homelab\/skills\/unslop\/SKILL\.md/);

    // Several roles need --out DIR (or --json).
    const noOut = run([...common, "--target", "omp-roles"]);

    assert.equal(noOut.status, 2);
    assert.match(noOut.stderr, /--out DIR or --json/);

    const rolesDir = join(dir, "omp-agents");
    const wrote = run([...common, "--target", "omp-roles", "--out", rolesDir]);

    assert.equal(wrote.status, 0, wrote.stderr);
    assert.match(wrote.stdout, /wrote 2 files/);
    assert.ok(existsSync(join(rolesDir, "router.md")));
    assert.ok(existsSync(join(rolesDir, "helper.md")));
    assert.match(
        readFileSync(join(rolesDir, "helper.md"), "utf8"),
        /model:\n  - llama-swap\/coder/,
    );

    const claude = run([...common, "--target", "claude-roles", "--role", "router"]);

    assert.equal(claude.status, 0, claude.stderr);
    assert.match(claude.stdout, /tools: "Read, Bash"/);

    const pi = run([...common, "--target", "pi-roles", "--role", "helper"]);

    assert.equal(pi.status, 0, pi.stderr);
    assert.match(pi.stdout, /model: llama-swap\/coder/);
    assert.match(pi.stdout, /thinking: low/);

    const skills = run([...common, "--target", "skills", "--json"]);

    assert.equal(skills.status, 0, skills.stderr);
    const skillDoc = JSON.parse(skills.stdout) as {
        files: Array<{ content: string }>;
    };
    const manifest = JSON.parse(skillDoc.files[0]!.content) as {
        skills: Array<{ name: string; source: string }>;
    };

    assert.deepEqual(manifest.skills, [
        {
            name: "unslop",
            source: "/repo/homelab/skills/unslop",
            trust: "trusted",
            scope: "global",
            disabled_in: [],
        },
    ]);

    const normalized = join(dir, "normalized.yaml");
    const yaml = run([...common, "--target", "yaml", "--out", normalized]);

    assert.equal(yaml.status, 0, yaml.stderr);
    assert.match(yaml.stdout, /wrote/);
    const checked = run(["validate", "--file", normalized, "--json"]);

    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).ok, true);

    const bad = run([...common, "--target", "nope"]);

    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Unknown --target/);
});

test("import converts legacy mcp-servers.json, installs a canonical file, respects --force, and never echoes secrets", () => {
    const dir = tempDir("import");
    const legacy = join(dir, "mcp-servers.json");

    writeFileSync(
        legacy,
        JSON.stringify({
            servers: {
                ome: {
                    command: { linux: "/bin/ome", windows: "node.exe" },
                    args: { linux: ["{harness}"], windows: ["m.js", "{harness}"] },
                    why: "Issue board.",
                },
                remote: { command: "x", env: { TOKEN: "${HADAL_TEST_SECRET}" } },
            },
            retired: { epiq: "renamed" },
        }),
    );

    const out = join(dir, "harness.yaml");
    const imported = run(["import", "--mcp-legacy", legacy, "--out", out, "--json"]);

    assert.equal(imported.status, 0, imported.stderr);
    const summary = JSON.parse(imported.stdout) as {
        ok: boolean;
        path: string;
        mcp_servers: string[];
        warnings: string[];
    };

    assert.equal(summary.ok, true);
    assert.equal(summary.path, out);
    assert.deepEqual(summary.mcp_servers, ["ome", "remote"]);
    assert.ok(existsSync(out));
    assert.equal(statSync(out).mode & 0o777, 0o600);

    const checked = run(["validate", "--file", out, "--json"]);

    assert.equal(checked.status, 0, checked.stderr);

    const shown = JSON.parse(run(["show", "--file", out, "--json"]).stdout) as {
        mcp_servers: Record<
            string,
            { description?: string; env?: Record<string, { env: string }> }
        >;
        retired_servers: Record<string, string>;
    };

    assert.equal(shown.mcp_servers.ome!.description, "Issue board.");
    assert.deepEqual(shown.mcp_servers.remote!.env, { TOKEN: { env: "HADAL_TEST_SECRET" } });
    assert.deepEqual(shown.retired_servers, { epiq: "renamed" });

    // Inline legacy secret is refused and the secret text is not echoed.
    const badLegacy = join(dir, "bad.json");

    writeFileSync(
        badLegacy,
        JSON.stringify({
            servers: { leak: { command: "x", env: { TOKEN: "inline-cli-secret-xyz" } } },
        }),
    );
    const bad = run([
        "import",
        "--mcp-legacy",
        badLegacy,
        "--out",
        join(dir, "bad.yaml"),
        "--json",
    ]);

    assert.equal(bad.status, 2);
    assert.match(bad.stdout, /inline values are not allowed/);
    assert.ok(!bad.stdout.includes("inline-cli-secret-xyz"));
    assert.ok(!bad.stderr.includes("inline-cli-secret-xyz"));

    // Canonical import to an existing data folder needs --force, then replaces it.
    const dataDir = tempDir("import-data");

    assert.equal(run(["init", "--data", dataDir]).status, 0);
    const fromPath = join(dir, "canonical.json");

    // Write a real canonical JSON from the fixture YAML's normalized config.
    const fixtureFile = join(dir, "fixture.yaml");

    writeFileSync(fixtureFile, fixtureConfig());
    const canonical = JSON.parse(run(["show", "--file", fixtureFile, "--json"]).stdout) as unknown;

    writeFileSync(fromPath, JSON.stringify(canonical));
    const refused = run(["import", "--from", fromPath, "--data", dataDir]);

    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /--force/);

    const replaced = run(["import", "--from", fromPath, "--data", dataDir, "--force", "--json"]);

    assert.equal(replaced.status, 0, replaced.stderr);
    assert.equal(JSON.parse(replaced.stdout).ok, true);
    const after = JSON.parse(run(["show", "--data", dataDir, "--json"]).stdout) as {
        roles: Record<string, unknown>;
    };

    assert.deepEqual(Object.keys(after.roles).sort(), ["helper", "router"]);

    // import supports a canonical base plus legacy MCP servers.
    const merged = run([
        "import",
        "--from",
        fromPath,
        "--mcp-legacy",
        legacy,
        "--out",
        join(dir, "merged.yaml"),
    ]);

    assert.equal(merged.status, 0, merged.stderr);
    const mergedShown = JSON.parse(
        run(["show", "--file", join(dir, "merged.yaml"), "--json"]).stdout,
    ) as { roles: Record<string, unknown>; mcp_servers: Record<string, unknown> };

    assert.deepEqual(Object.keys(mergedShown.roles).sort(), ["helper", "router"]);
    assert.deepEqual(Object.keys(mergedShown.mcp_servers).sort(), ["ome", "remote"]);
});
