/**
 * `hadal harness`: the command line for HADAL's canonical harness config (`<data folder>/harness.yaml`).
 *
 *   init       write a starter config
 *   import     validate and install a canonical file, or convert a legacy mcp-servers.json
 *   show       print the normalized config (--json for JSON; env references only, never values)
 *   validate   check a config strictly; exit 2 on errors
 *   export     render MCP configs, role Markdown, the skills manifest, or normalized YAML
 *
 * This command never starts a server and never resolves env references into its output: previews show `${NAME}`.
 * Files written with `--out` resolve env references for the target harness and are created with mode 0600.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { resolveDataDir } from "../server/env.ts";
import {
    currentPlatform,
    configToJson,
    MCP_TARGETS,
    renderMcpTarget,
    renderRoles,
    renderSkillsManifest,
    ROLE_TARGETS,
    type McpTarget,
    type RenderOptions,
    type RenderedFile,
    type RoleTarget,
} from "../server/harness/render.ts";
import { legacyMcpToConfig } from "../server/harness/legacy.ts";
import {
    formatHarnessYaml,
    HARNESS_SCHEMA_VERSION,
    type HarnessConfig,
    type Platform,
} from "../server/harness/schema.ts";
import { decodeHarnessText, HARNESS_FILE } from "../server/harness/store.ts";

const USAGE = `Usage: hadal harness <command> [options]

Commands:
  init       [--file PATH] [--data DIR] [--force]
             Write a starter harness.yaml (default: <data folder>/harness.yaml).
  validate   [--file PATH] [--data DIR] [--json]
             Check a harness config strictly. Exit 0 when valid, 2 on errors.
  show       [--file PATH] [--data DIR] [--json]
             Print the normalized config. --json prints the canonical JSON; env references stay references.
  import     (--from FILE | --mcp-legacy FILE) [--out PATH] [--file PATH] [--data DIR] [--force] [--json]
             Install a canonical YAML/JSON config, or convert a legacy mcp-servers.json (with --from as its base).
  export     --target TARGET [--file PATH] [--data DIR] [--out PATH] [--json] [--role NAME]
             [--repo DIR] [--python PATH] [--harness NAME] [--project NAME] [--platform OS] [--skills-dir DIR]
             [--dry-run]
             Render a target. Targets:
               ${MCP_TARGETS.join(", ")}     MCP server config (hadal: mcp-servers.json)
               ${ROLE_TARGETS.map((name) => `${name}-roles`).join(", ")}   role Markdown (directory or one role)
               skills                         skills manifest JSON
               yaml                           normalized harness.yaml

Options:
  --data DIR       data folder (default: HADAL_DIR, else ~/.hadal)
  --file PATH      harness config file (default: <data folder>/${HARNESS_FILE})
  --json           JSON output (show, import, export, validate); secrets/env values are never printed
  --out PATH       write export output to PATH (a file, or a directory for role sets)
  --force          overwrite an existing file (init, import)
  --dry-run        print what export would write without writing
  -h, --help       show this help

Schema version: ${HARNESS_SCHEMA_VERSION}. The file holds roles, skills, mcp_servers and policies; MCP env values
must be references ({env: NAME} or "\${NAME}"), never inline secrets.`;

const PLATFORMS: readonly Platform[] = ["linux", "windows", "darwin"];

interface Args {
    command?: string;
    data?: string;
    file?: string;
    json: boolean;
    out?: string;
    target?: string;
    harness?: string;
    role?: string;
    repo?: string;
    python?: string;
    project?: string;
    platform?: Platform;
    skillsDir?: string;
    dryRun: boolean;
    force: boolean;
    from?: string;
    mcpLegacy?: string;
    help: boolean;
}

function fail(message: string, code = 2): never {
    process.stderr.write(`${message}\n`);
    process.exit(code);
}

function parseArgs(argv: string[]): Args {
    const args: Args = { json: false, dryRun: false, force: false, help: false };
    let index = 0;

    if (argv[0] !== undefined && !argv[0].startsWith("-")) {
        args.command = argv[0];
        index = 1;
    }

    const value = (flag: string): string => {
        const next = argv[++index];

        if (next === undefined) {
            fail(`${flag} needs a value.\n\n${USAGE}`);
        }

        return next;
    };

    for (; index < argv.length; index++) {
        const arg = argv[index]!;

        if (arg === "-h" || arg === "--help") {
            args.help = true;
        } else if (arg === "--json") {
            args.json = true;
        } else if (arg === "--dry-run") {
            args.dryRun = true;
        } else if (arg === "--force") {
            args.force = true;
        } else if (arg === "--data") {
            args.data = value(arg);
        } else if (arg === "--file") {
            args.file = value(arg);
        } else if (arg === "--out") {
            args.out = value(arg);
        } else if (arg === "--target") {
            args.target = value(arg);
        } else if (arg === "--harness") {
            args.harness = value(arg);
        } else if (arg === "--role") {
            args.role = value(arg);
        } else if (arg === "--repo") {
            args.repo = value(arg);
        } else if (arg === "--python") {
            args.python = value(arg);
        } else if (arg === "--project") {
            args.project = value(arg);
        } else if (arg === "--skills-dir") {
            args.skillsDir = value(arg);
        } else if (arg === "--platform") {
            const platform = value(arg);

            if (!PLATFORMS.includes(platform as Platform)) {
                fail(`--platform must be one of: ${PLATFORMS.join(", ")}`);
            }

            args.platform = platform as Platform;
        } else if (arg === "--from") {
            args.from = value(arg);
        } else if (arg === "--mcp-legacy") {
            args.mcpLegacy = value(arg);
        } else {
            fail(`Unknown option ${arg}.\n\n${USAGE}`);
        }
    }

    return args;
}

function configPath(args: Args): string {
    if (args.file !== undefined) {
        return resolve(args.file);
    }

    const data = resolve(args.data ?? resolveDataDir());

    return join(data, HARNESS_FILE);
}

function readSource(path: string): { text?: string; error?: string } {
    try {
        if (!statSync(path).isFile()) {
            return { error: `${path} is not a file` };
        }

        return { text: readFileSync(path, "utf8") };
    } catch (error) {
        const code = (error as { code?: string }).code;

        if (code === "ENOENT") {
            return { error: `No harness config at ${path}` };
        }

        return {
            error: `Could not read ${path}: ${error instanceof Error ? error.message : String(error)}`,
        };
    }
}

function loadConfig(path: string): {
    config?: HarnessConfig;
    errors: string[];
    warnings: string[];
    missing?: boolean;
} {
    const source = readSource(path);

    if (source.text === undefined) {
        return { errors: [source.error ?? `Could not read ${path}`], warnings: [], missing: true };
    }

    const decoded = decodeHarnessText(source.text, path.endsWith(".json") ? path : HARNESS_FILE);

    return decoded;
}

function summary(config: HarnessConfig): Record<string, unknown> {
    return {
        schema_version: config.schema_version,
        roles: Object.keys(config.roles).sort(),
        skills: Object.keys(config.skills).sort(),
        mcp_servers: Object.keys(config.mcp_servers).sort(),
        ...(config.metadata === undefined ? {} : { metadata: config.metadata }),
    };
}

function writeOutput(path: string, text: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { encoding: "utf8", mode: 0o600 });
    chmodSync(path, 0o600);
}

function renderOptions(args: Args, harness: string, resolveEnv: boolean): RenderOptions {
    return {
        harness,
        platform: args.platform ?? currentPlatform(),
        env: process.env,
        repo: args.repo ?? process.env.HADAL_HARNESS_REPO ?? process.cwd(),
        python: args.python ?? process.env.HADAL_HARNESS_PYTHON ?? "python3",
        ...(args.project === undefined ? {} : { project: args.project }),
        ...(args.skillsDir === undefined ? {} : { skillsDir: args.skillsDir }),
        ...(args.role === undefined ? {} : { role: args.role }),
        resolveEnv,
    };
}

function commandInit(args: Args): void {
    const path = configPath(args);

    if (existsSync(path) && !args.force) {
        fail(`${path} already exists; pass --force to overwrite it.`, 1);
    }

    const text = `# HADAL canonical harness config. Schema: docs/harness-config.md (schema_version ${HARNESS_SCHEMA_VERSION}).
# Roles, skills, MCP servers and permissions live here; other harnesses render from this file with
# \`hadal harness export\`. MCP env values are references ({env: NAME} or "\${NAME}"), never inline secrets.
schema_version: ${HARNESS_SCHEMA_VERSION}
metadata:
  name: "HADAL harness"
  generator: "hadal harness init"
roles: {}
skills: {}
mcp_servers: {}
`;

    if (!args.dryRun) {
        writeOutput(path, text);
    }

    if (args.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, path, written: !args.dryRun })}\n`);
    } else {
        process.stdout.write(`${args.dryRun ? "would write" : "wrote"} ${path}\n`);
    }
}

function commandValidate(args: Args): void {
    const path = configPath(args);
    const checked = loadConfig(path);
    const ok = checked.config !== undefined && checked.errors.length === 0;

    if (args.json) {
        process.stdout.write(
            `${JSON.stringify(
                { ok, path, errors: checked.errors, warnings: checked.warnings },
                null,
                2,
            )}\n`,
        );
    } else if (ok) {
        process.stdout.write(`ok: ${path}\n`);

        for (const warning of checked.warnings) {
            process.stderr.write(`warning: ${warning}\n`);
        }
    } else {
        for (const error of checked.errors) {
            process.stderr.write(`${error}\n`);
        }
    }

    if (!ok) {
        process.exit(2);
    }
}

function commandShow(args: Args): void {
    const path = configPath(args);
    const checked = loadConfig(path);

    if (checked.config === undefined || checked.errors.length > 0) {
        if (args.json) {
            process.stdout.write(
                `${JSON.stringify(
                    { ok: false, path, errors: checked.errors, warnings: checked.warnings },
                    null,
                    2,
                )}\n`,
            );
        } else {
            for (const error of checked.errors) {
                process.stderr.write(`${error}\n`);
            }
        }

        process.exit(checked.missing === true ? 1 : 2);
    }

    if (args.json) {
        process.stdout.write(configToJson(checked.config));
    } else {
        const config = checked.config;
        const lines = [
            `Harness config: ${path}`,
            `schema_version: ${config.schema_version}`,
            `roles (${String(Object.keys(config.roles).length)}): ${Object.keys(config.roles).sort().join(", ") || "none"}`,
            `skills (${String(Object.keys(config.skills).length)}): ${Object.keys(config.skills).sort().join(", ") || "none"}`,
            `MCP servers (${String(Object.keys(config.mcp_servers).length)}): ${Object.keys(config.mcp_servers).sort().join(", ") || "none"}`,
            `policies: ${config.policies === undefined ? "none" : "set"}`,
        ];

        if (config.metadata !== undefined) {
            lines.push(`metadata: ${JSON.stringify(config.metadata)}`);
        }

        process.stdout.write(`${lines.join("\n")}\n`);

        for (const warning of checked.warnings) {
            process.stderr.write(`warning: ${warning}\n`);
        }
    }
}

function commandImport(args: Args): void {
    if (args.from === undefined && args.mcpLegacy === undefined) {
        fail(
            "import needs --from FILE (canonical config) or --mcp-legacy FILE (legacy mcp-servers.json).",
        );
    }

    const out = args.out === undefined ? configPath(args) : resolve(args.out);
    let base: Partial<HarnessConfig> | undefined;
    let config: HarnessConfig | undefined;
    let errors: string[] = [];
    let warnings: string[] = [];

    if (args.from !== undefined) {
        const source = readSource(resolve(args.from));

        if (source.text === undefined) {
            fail(source.error ?? `Could not read ${args.from}`, 1);
        }

        const decoded = decodeHarnessText(source.text, args.from);

        if (decoded.config === undefined) {
            if (args.mcpLegacy !== undefined) {
                fail(decoded.errors.join("\n"));
            }

            errors = decoded.errors;
            warnings = decoded.warnings;
        } else if (args.mcpLegacy === undefined) {
            config = decoded.config;
            warnings = decoded.warnings;
        } else {
            base = decoded.config;
        }
    } else if (existsSync(out)) {
        const existing = loadConfig(out);

        if (existing.config !== undefined) {
            base = existing.config;
        }
    }

    if (args.mcpLegacy !== undefined && config === undefined) {
        const legacyPath = resolve(args.mcpLegacy);
        const source = readSource(legacyPath);

        if (source.text === undefined) {
            fail(source.error ?? `Could not read ${args.mcpLegacy}`, 1);
        }

        let raw: unknown;

        try {
            raw = JSON.parse(source.text);
        } catch (error) {
            fail(
                `${args.mcpLegacy}: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
            );
        }

        const converted = legacyMcpToConfig(raw, args.mcpLegacy, base);

        config = converted.config;
        errors = [...errors, ...converted.errors];
        warnings = [...warnings, ...converted.warnings];
    }

    if (config === undefined) {
        if (args.json) {
            process.stdout.write(
                `${JSON.stringify({ ok: false, path: out, errors, warnings }, null, 2)}\n`,
            );
        } else {
            for (const error of errors) {
                process.stderr.write(`${error}\n`);
            }
        }

        process.exit(2);
    }

    if (existsSync(out) && !args.force && args.out === undefined) {
        fail(`${out} already exists; pass --force to overwrite it.`, 1);
    }

    const text = formatHarnessYaml(config);

    if (!args.dryRun) {
        writeOutput(out, text);
    }

    if (args.json) {
        process.stdout.write(
            `${JSON.stringify(
                { ok: true, path: out, written: !args.dryRun, ...summary(config), warnings },
                null,
                2,
            )}\n`,
        );
    } else {
        process.stdout.write(
            `${args.dryRun ? "would write" : "wrote"} ${out} (${String(Object.keys(config.roles).length)} roles, ${String(Object.keys(config.skills).length)} skills, ${String(Object.keys(config.mcp_servers).length)} MCP servers)\n`,
        );

        for (const warning of warnings) {
            process.stderr.write(`warning: ${warning}\n`);
        }
    }
}

type ExportPlan = {
    files: Array<{ name: string; content: string; masked: string }>;
    warnings: string[];
    roleSet: boolean;
};

function planExport(args: Args, config: HarnessConfig, target: string): ExportPlan {
    if (target === "yaml") {
        const text = formatHarnessYaml(config);

        return {
            files: [{ name: HARNESS_FILE, content: text, masked: text }],
            warnings: [],
            roleSet: false,
        };
    }

    if ((MCP_TARGETS as readonly string[]).includes(target)) {
        const harness = args.harness ?? (target === "hadal" ? "hadal" : target);
        const resolved = renderMcpTarget(
            config,
            target as McpTarget,
            renderOptions(args, harness, true),
        );
        const masked = renderMcpTarget(
            config,
            target as McpTarget,
            renderOptions(args, harness, false),
        );

        return {
            files: resolved.files.map((file, index) => ({
                name: file.name,
                content: file.content,
                masked: masked.files[index]?.content ?? file.content,
            })),
            warnings: resolved.warnings,
            roleSet: false,
        };
    }

    if (target === "skills") {
        const resolved = renderSkillsManifest(config, renderOptions(args, "skills", true));
        const masked = renderSkillsManifest(config, renderOptions(args, "skills", false));

        return {
            files: resolved.files.map((file, index) => ({
                name: file.name,
                content: file.content,
                masked: masked.files[index]?.content ?? file.content,
            })),
            warnings: resolved.warnings,
            roleSet: false,
        };
    }

    if (target.endsWith("-roles")) {
        const name = target.slice(0, -"-roles".length);

        if (!(ROLE_TARGETS as readonly string[]).includes(name)) {
            fail(
                `--target ${target} is not a role target (${ROLE_TARGETS.map((each) => `${each}-roles`).join(", ")}).`,
            );
        }

        const harness = args.harness ?? name;
        const resolved = renderRoles(
            config,
            name as RoleTarget,
            renderOptions(args, harness, true),
        );
        const masked = renderRoles(config, name as RoleTarget, renderOptions(args, harness, false));
        const maskedByName = new Map(masked.files.map((file) => [file.name, file.content]));

        return {
            files: resolved.files.map((file) => ({
                name: file.name,
                content: file.content,
                masked: maskedByName.get(file.name) ?? file.content,
            })),
            warnings: resolved.warnings,
            roleSet: args.role === undefined,
        };
    }

    fail(
        `Unknown --target ${JSON.stringify(target)}. Use one of: ${MCP_TARGETS.join(", ")}, ${ROLE_TARGETS.map((name) => `${name}-roles`).join(", ")}, skills, yaml.`,
    );
}

function writeRoleOutput(out: string, files: RenderedFile[]): string[] {
    const exists = existsSync(out);
    const isDir = exists && statSync(out).isDirectory();
    const written: string[] = [];

    if (files.length === 1 && !isDir) {
        writeOutput(out, files[0]!.content);
        written.push(out);

        return written;
    }

    if (exists && !isDir) {
        fail(`${out} is a file; role export with several roles needs a directory.`);
    }

    mkdirSync(out, { recursive: true });

    for (const file of files) {
        const path = join(out, file.name);

        writeOutput(path, file.content);
        written.push(path);
    }

    return written;
}

function commandExport(args: Args): void {
    if (args.target === undefined) {
        fail(`export needs --target.\n\n${USAGE}`);
    }

    const path = configPath(args);
    const checked = loadConfig(path);

    if (checked.config === undefined || checked.errors.length > 0) {
        if (args.json) {
            process.stdout.write(
                `${JSON.stringify({ ok: false, path, errors: checked.errors, warnings: checked.warnings }, null, 2)}\n`,
            );
        } else {
            for (const error of checked.errors) {
                process.stderr.write(`${error}\n`);
            }
        }

        process.exit(2);
    }

    const target = args.target;
    const plan = planExport(args, checked.config, target);
    const out = args.out === undefined ? undefined : resolve(args.out);
    let written: string[] = [];

    if (out !== undefined && !args.dryRun && !args.json) {
        written = plan.roleSet
            ? writeRoleOutput(out, plan.files)
            : writeSingle(out, plan.files[0]!);

        process.stdout.write(
            `wrote ${written.length === 1 ? written[0] : `${String(written.length)} files under ${out}`}\n`,
        );

        for (const warning of plan.warnings) {
            process.stderr.write(`warning: ${warning}\n`);
        }

        return;
    }

    if (out !== undefined && !args.dryRun && args.json) {
        written = plan.roleSet
            ? writeRoleOutput(out, plan.files)
            : writeSingle(out, plan.files[0]!);

        const result = {
            ok: true,
            target,
            written,
            files: plan.files.map((file) => ({ name: file.name, content: file.masked })),
            warnings: plan.warnings,
        };

        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);

        return;
    }

    if (args.json) {
        process.stdout.write(
            `${JSON.stringify(
                {
                    ok: true,
                    target,
                    ...(args.dryRun && out !== undefined ? { wouldWrite: out } : {}),
                    files: plan.files.map((file) => ({ name: file.name, content: file.masked })),
                    warnings: plan.warnings,
                },
                null,
                2,
            )}\n`,
        );

        return;
    }

    if (args.dryRun && out !== undefined) {
        process.stdout.write(
            `would write ${plan.files.length === 1 ? out : `${String(plan.files.length)} files under ${out}`}\n`,
        );
    } else if (plan.files.length !== 1) {
        fail(`This target writes ${String(plan.files.length)} files; pass --out DIR or --json.`);
    } else if (!args.dryRun) {
        process.stdout.write(plan.files[0]!.masked);
    }

    for (const warning of plan.warnings) {
        process.stderr.write(`warning: ${warning}\n`);
    }
}

function writeSingle(out: string, file: RenderedFile): string[] {
    writeOutput(out, file.content);

    return [out];
}

const args = parseArgs(process.argv.slice(2));

if (args.help || args.command === undefined) {
    process.stdout.write(`${USAGE}\n`);
    process.exit(args.help ? 0 : 0);
}

switch (args.command) {
    case "init":
        commandInit(args);
        break;
    case "validate":
        commandValidate(args);
        break;
    case "show":
        commandShow(args);
        break;
    case "import":
        commandImport(args);
        break;
    case "export":
        commandExport(args);
        break;
    default:
        fail(`Unknown harness command ${JSON.stringify(args.command)}.\n\n${USAGE}`);
}
