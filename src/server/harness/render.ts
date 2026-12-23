/**
 * Renderers from the canonical harness config into the files other harnesses read: MCP server configs for HADAL,
 * Pi, OMP, OpenCode, Claude Code, Codex and Empryo; role Markdown for OMP, Claude Code, Pi/HADAL; and the skills
 * manifest. Server filters (`platforms`, `requires`, `project`, `disabled_in`), `{python}`/`{repo}`/`{harness}`
 * substitutions, and env references apply here. Env values are resolved only where a target file needs them; errors
 * and summaries name variables, never values.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
    HarnessConfig,
    McpServer,
    Permissions,
    Platform,
    Role,
    Skill,
    Thinking,
} from "./schema.ts";

export const MCP_TARGETS = ["hadal", "pi", "omp", "claude", "opencode", "codex", "empryo"] as const;
export type McpTarget = (typeof MCP_TARGETS)[number];

export const ROLE_TARGETS = ["omp", "claude", "pi", "hadal", "opencode"] as const;
export type RoleTarget = (typeof ROLE_TARGETS)[number];

export type RenderOptions = {
    /** The harness the rendered output is for (filters `disabled_in`/`only`, fills `{harness}`). */
    harness: string;
    platform?: Platform;
    env?: NodeJS.ProcessEnv;
    repo?: string;
    python?: string;
    /** When set, only servers with this `project` value are rendered; unset selects global servers. */
    project?: string;
    /** Resolve env references to their values (true for files other harnesses read); false keeps `${VAR}`. */
    resolveEnv?: boolean;
    /** Base folder shown in skill paths in role prompts, and where autoload skills are read from. */
    skillsDir?: string;
    /** Render only this role. */
    role?: string;
};

export type RenderedFile = { name: string; content: string };

export type RenderResult = {
    files: RenderedFile[];
    warnings: string[];
};

export type ActiveServer = {
    name: string;
    disabled: boolean;
    command?: string;
    args: string[];
    url?: string;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    timeout?: number;
    description?: string;
};

export function currentPlatform(platform = process.platform): Platform {
    if (platform === "win32") {
        return "windows";
    }

    if (platform === "darwin") {
        return "darwin";
    }

    return "linux";
}

function expandHome(path: string, home = homedir()): string {
    if (path === "~") {
        return home;
    }

    if (path.startsWith("~/")) {
        return join(home, path.slice(2));
    }

    return path;
}

export function substitute(text: string, options: RenderOptions): string {
    let out = text.replaceAll("{harness}", options.harness);

    if (options.repo !== undefined) {
        out = out.replaceAll("{repo}", options.repo);
    }

    if (options.python !== undefined) {
        out = out.replaceAll("{python}", options.python);
    }

    return out;
}

function pickPlatform<T>(
    value: T | Partial<Record<Platform, T>> | undefined,
    platform: Platform,
): { ok: true; value?: T } | { ok: false } {
    if (value === undefined) {
        return { ok: true, value: undefined };
    }

    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        const map = value as Partial<Record<Platform, T>>;

        if (!Object.hasOwn(map, platform)) {
            return { ok: false };
        }

        return { ok: true, value: map[platform] };
    }

    return { ok: true, value: value as T };
}

function resolveEnvRefs(
    refs: Record<string, { env: string }> | undefined,
    env: NodeJS.ProcessEnv,
    resolve: boolean,
    where: string,
    warnings: string[],
): { values?: Record<string, string>; missing?: string } {
    if (refs === undefined) {
        return {};
    }

    const values: Record<string, string> = {};

    for (const [name, ref] of Object.entries(refs)) {
        const value = env[ref.env];

        if (value === undefined) {
            const message = `${where}: env ${ref.env} is not set; skipped`;

            warnings.push(message);

            return { missing: ref.env };
        }

        values[name] = resolve ? value : `\${${ref.env}}`;
    }

    return { values };
}

/** The servers active for one harness after all filters, with resolved or masked env values. */
export function activeServers(
    config: HarnessConfig,
    options: RenderOptions,
): { servers: ActiveServer[]; warnings: string[] } {
    const platform = options.platform ?? currentPlatform();
    const env = options.env ?? process.env;
    const resolve = options.resolveEnv ?? true;
    const servers: ActiveServer[] = [];
    const warnings: string[] = [];

    for (const [name, server] of Object.entries(config.mcp_servers)) {
        if (server.disabled) {
            continue;
        }

        if (server.project !== options.project) {
            continue;
        }

        if (server.platforms !== undefined && !server.platforms.includes(platform)) {
            continue;
        }

        if (server.requires !== undefined) {
            const required = expandHome(substitute(server.requires, options));

            if (!existsSync(required)) {
                continue;
            }
        }

        const active = activateServer(name, server, platform, options, env, resolve, warnings);

        if (active !== undefined) {
            servers.push(active);
        }
    }

    return { servers, warnings };
}

function activateServer(
    name: string,
    server: McpServer,
    platform: Platform,
    options: RenderOptions,
    env: NodeJS.ProcessEnv,
    resolve: boolean,
    warnings: string[],
): ActiveServer | undefined {
    const disabled = server.disabled_in.includes(options.harness);
    const active: ActiveServer = {
        name,
        disabled,
        args: [],
    };

    if (server.timeout !== undefined) {
        active.timeout = server.timeout;
    }

    if (server.url !== undefined) {
        active.url = substitute(server.url, options);
    } else {
        const command = pickPlatform(server.command, platform);

        if (!command.ok) {
            return undefined;
        }

        const args = pickPlatform(server.args, platform);

        if (!args.ok) {
            return undefined;
        }

        active.command = substitute(command.value!, options);
        active.args = (args.value ?? []).map((arg) => substitute(arg, options));
    }

    const { values: envValues, missing: missingEnv } = resolveEnvRefs(
        server.env,
        env,
        resolve,
        `MCP server ${JSON.stringify(name)}`,
        warnings,
    );

    if (missingEnv !== undefined) {
        return undefined;
    }

    if (envValues !== undefined && Object.keys(envValues).length > 0) {
        active.env = envValues;
    }

    const { values: headerValues, missing: missingHeader } = resolveEnvRefs(
        server.headers,
        env,
        resolve,
        `MCP server ${JSON.stringify(name)} headers`,
        warnings,
    );

    if (missingHeader !== undefined) {
        return undefined;
    }

    if (headerValues !== undefined && Object.keys(headerValues).length > 0) {
        active.headers = headerValues;
    }

    if (server.description !== undefined) {
        active.description = server.description;
    }

    return active;
}

function jsonFile(name: string, value: unknown): RenderedFile {
    return { name, content: `${JSON.stringify(value, null, 2)}\n` };
}

function mcpEntryFor(target: McpTarget, server: ActiveServer): Record<string, unknown> {
    const entry: Record<string, unknown> = {};

    if (target === "hadal" || target === "pi" || target === "omp" || target === "claude") {
        if (server.command !== undefined) {
            entry.command = server.command;
            entry.args = server.args;
        }

        if (server.url !== undefined) {
            entry.url = server.url;
        }

        if (server.env !== undefined) {
            entry.env = server.env;
        }

        if (server.headers !== undefined) {
            entry.headers = server.headers;
        }

        if (server.timeout !== undefined) {
            entry.timeout = server.timeout;
        }

        if (target === "hadal" && server.description !== undefined) {
            entry.description = server.description;
        }

        if (server.disabled) {
            entry.enabled = false;
        }

        return entry;
    }

    if (target === "empryo") {
        entry.name = server.name;

        if (server.command !== undefined) {
            entry.command = server.command;
            entry.args = server.args;
        }

        if (server.url !== undefined) {
            entry.url = server.url;
            entry.transport = "http";
        }

        if (server.env !== undefined) {
            entry.env = server.env;
        }

        if (server.headers !== undefined) {
            entry.headers = server.headers;
        }

        if (server.timeout !== undefined) {
            entry.timeout = server.timeout;
        }

        return entry;
    }

    if (target === "opencode") {
        if (server.url !== undefined) {
            entry.type = "remote";
            entry.url = server.url;
        } else {
            entry.type = "local";
            entry.command = [server.command ?? "", ...server.args];
        }

        entry.enabled = !server.disabled;

        if (server.env !== undefined) {
            entry.environment = server.env;
        }

        if (server.headers !== undefined) {
            entry.headers = server.headers;
        }

        return entry;
    }

    throw new Error(`unsupported MCP target ${target}`);
}

function tomlString(value: string): string {
    return JSON.stringify(value);
}

function tomlKey(key: string): string {
    return /^[A-Za-z0-9_-]+$/.test(key) ? key : tomlString(key);
}

function renderCodexToml(servers: ActiveServer[]): string {
    const lines: string[] = [];

    for (const server of servers) {
        lines.push(`[mcp_servers.${tomlKey(server.name)}]`);

        if (server.command !== undefined) {
            lines.push(`command = ${tomlString(server.command)}`);

            if (server.args.length > 0) {
                lines.push(`args = [${server.args.map(tomlString).join(", ")}]`);
            }
        }

        if (server.url !== undefined) {
            lines.push(`url = ${tomlString(server.url)}`);
        }

        if (server.timeout !== undefined) {
            lines.push(`timeout = ${String(server.timeout)}`);
        }

        if (server.disabled) {
            lines.push("enabled = false");
        }

        if (server.env !== undefined) {
            const pairs = Object.entries(server.env)
                .map(([name, value]) => `${tomlKey(name)} = ${tomlString(value)}`)
                .join(", ");

            lines.push(`env = { ${pairs} }`);
        }

        if (server.headers !== undefined) {
            const pairs = Object.entries(server.headers)
                .map(([name, value]) => `${tomlKey(name)} = ${tomlString(value)}`)
                .join(", ");

            lines.push(`headers = { ${pairs} }`);
        }

        lines.push("");
    }

    return `${lines.join("\n").trimEnd()}\n`;
}

/** Render one MCP target config file. `resolveEnv` defaults to true; set false for a masked preview. */
export function renderMcpTarget(
    config: HarnessConfig,
    target: McpTarget,
    options: RenderOptions,
): RenderResult {
    const { servers, warnings } = activeServers(config, { ...options, harness: options.harness });

    if (target === "codex") {
        return {
            files: [{ name: "config.toml", content: renderCodexToml(servers) }],
            warnings,
        };
    }

    if (target === "opencode") {
        const mcp: Record<string, unknown> = {};

        for (const server of servers) {
            mcp[server.name] = mcpEntryFor(target, server);
        }

        return {
            files: [
                jsonFile("opencode.json", {
                    $schema: "https://opencode.ai/config.json",
                    mcp,
                }),
            ],
            warnings,
        };
    }

    if (target === "empryo") {
        return {
            files: [
                jsonFile("config.json", {
                    mcpServers: servers.map((server) => mcpEntryFor(target, server)),
                }),
            ],
            warnings,
        };
    }

    const entries: Record<string, unknown> = {};

    for (const server of servers) {
        entries[server.name] = mcpEntryFor(target, server);
    }

    return {
        files: [
            jsonFile(target === "hadal" ? "mcp-servers.json" : `${target}.json`, {
                mcpServers: entries,
            }),
        ],
        warnings,
    };
}

/** The raw `mcpServers` mapping for HADAL's own runtime, before merging with `mcp-servers.json`. */
export function hadalMcpEntries(
    config: HarnessConfig,
    options: RenderOptions,
): { entries: Record<string, Record<string, unknown>>; warnings: string[] } {
    const { servers, warnings } = activeServers(config, { ...options, harness: "hadal" });
    const entries: Record<string, Record<string, unknown>> = {};

    for (const server of servers) {
        entries[server.name] = mcpEntryFor("hadal", server);
    }

    return { entries, warnings };
}

function yamlFrontValue(value: string): string {
    if (/^[A-Za-z0-9_][A-Za-z0-9_.@/ -]*$/.test(value) && !/^(true|false|null|~)$/i.test(value)) {
        return value;
    }

    return JSON.stringify(value);
}

function frontmatter(lines: string[]): string {
    return `---\n${lines.join("\n")}\n---\n\n`;
}

function yamlListKey(key: string, values: string[]): string[] {
    return [`${key}:`, ...values.map((value) => `  - ${yamlFrontValue(value)}`)];
}

function skillPath(config: HarnessConfig, options: RenderOptions, skill: string): string {
    if (options.skillsDir !== undefined) {
        const root = options.skillsDir;

        return root.endsWith("/") ? `${root}${skill}/SKILL.md` : `${root}/${skill}/SKILL.md`;
    }

    const declared = config.skills[skill];

    if (declared !== undefined) {
        const source = substitute(declared.source, options).replace(/\/+$/, "");

        return source.endsWith(".md") ? source : `${source}/SKILL.md`;
    }

    return `~/.agents/skills/${skill}/SKILL.md`;
}

function skillsNote(config: HarnessConfig, skills: string[], options: RenderOptions): string {
    if (skills.length === 0) {
        return "";
    }

    const paths = skills.map((skill) => `\`${skillPath(config, options, skill)}\``).join(", ");

    return `\n## Skills on demand\n\nOpen a skill's SKILL.md only when the task calls for it: ${paths}.\n`;
}

function autoloadText(
    roleName: string,
    role: Role,
    options: RenderOptions,
    warnings: string[],
): string {
    let out = "";

    for (const name of role.autoload) {
        const skill =
            options.skillsDir === undefined
                ? undefined
                : join(expandHome(options.skillsDir), name, "SKILL.md");

        if (skill !== undefined && existsSync(skill)) {
            out += `\n## Skill (always on): ${name}\n\n${readFileSync(skill, "utf8").trim()}\n`;
        } else {
            warnings.push(
                `role ${JSON.stringify(roleName)}: autoload skill ${JSON.stringify(name)} is not readable under the skills folder; listed by path only`,
            );
        }
    }

    return out;
}

function roleModel(role: Role): string | undefined {
    if (role.model === undefined) {
        return undefined;
    }

    if (role.model.includes("/")) {
        return role.model;
    }

    return `${role.provider ?? "llama-swap"}/${role.model}`;
}

function toolsFor(role: Role, target: string): string[] {
    const configured = role.tools[target] ?? role.tools.default;

    if (configured !== undefined) {
        return configured;
    }

    if (target === "pi" || target === "hadal") {
        const omp = role.tools.omp ?? [];

        return omp.filter((tool) => ["read", "write", "edit", "bash"].includes(tool));
    }

    if (target === "claude") {
        return role.tools.omp ?? [];
    }

    return [];
}

function renderOmpRole(
    config: HarnessConfig,
    name: string,
    role: Role,
    options: RenderOptions,
): string {
    const lines = [
        `name: ${yamlFrontValue(name)}`,
        `description: ${yamlFrontValue(role.description)}`,
    ];
    const tools = role.tools.omp ?? role.tools.default ?? [];

    lines.push(...yamlListKey("tools", tools.includes("yield") ? tools : [...tools, "yield"]));

    const model = roleModel(role);

    if (model !== undefined) {
        lines.push(...yamlListKey("model", [model]));
    }

    lines.push(`thinkingLevel: ${yamlFrontValue(role.thinking)}`);

    if (role.spawns.length > 0) {
        lines.push(...yamlListKey("spawns", role.spawns));
    }

    if (role.autoload.length > 0) {
        lines.push(...yamlListKey("autoloadSkills", role.autoload));
    }

    return frontmatter(lines) + role.body + skillsNote(config, role.skills, options);
}

function renderClaudeRole(
    config: HarnessConfig,
    name: string,
    role: Role,
    options: RenderOptions,
): string {
    const lines = [
        `name: ${yamlFrontValue(name)}`,
        `description: ${yamlFrontValue(role.description)}`,
    ];

    if (role.model !== undefined) {
        lines.push(`model: ${yamlFrontValue(role.model)}`);
    }

    const tools = toolsFor(role, "claude");

    if (tools.length > 0) {
        lines.push(`tools: ${JSON.stringify(tools.join(", "))}`);
    }

    const skills = [
        ...role.autoload,
        ...role.skills.filter((skill) => !role.autoload.includes(skill)),
    ];

    return frontmatter(lines) + role.body + skillsNote(config, skills, options);
}

function renderPiRole(
    config: HarnessConfig,
    name: string,
    role: Role,
    options: RenderOptions,
    warnings: string[],
): string {
    const lines = [`description: ${yamlFrontValue(role.description)}`];
    const model = roleModel(role);

    if (model !== undefined) {
        lines.push(`model: ${yamlFrontValue(model)}`);
    }

    lines.push(`thinking: ${yamlFrontValue(role.thinking)}`);
    const tools = toolsFor(role, "pi");

    if (tools.length > 0) {
        lines.push(`tools: ${yamlFrontValue(tools.join(", "))}`);
    }

    return (
        frontmatter(lines) +
        role.body +
        autoloadText(name, role, options, warnings) +
        skillsNote(config, role.skills, options)
    );
}

function mergePermissions(
    base: Permissions | undefined,
    next: Permissions | undefined,
): Permissions | undefined {
    if (base === undefined && next === undefined) {
        return undefined;
    }

    const allow = next?.shell?.allow ?? base?.shell?.allow;
    const deny = [...new Set([...(base?.shell?.deny ?? []), ...(next?.shell?.deny ?? [])])];
    const out: Permissions = {};
    const edit = next?.edit ?? base?.edit;

    if (edit !== undefined) {
        out.edit = edit;
    }

    if (allow !== undefined || deny.length > 0) {
        out.shell = {};

        if (allow !== undefined) {
            out.shell.allow = allow;
        }

        if (deny.length > 0) {
            out.shell.deny = deny;
        }
    }

    const external = next?.external_directory ?? base?.external_directory;

    if (external !== undefined) {
        out.external_directory = external;
    }

    return out;
}

/** Permissions after precedence: policies.permissions, policies.harnesses[target], then the role's own. */
export function effectivePermissions(
    config: HarnessConfig,
    role: Role,
    target: string,
): Permissions | undefined {
    const defaults = mergePermissions(
        config.policies?.permissions,
        config.policies?.harnesses?.[target],
    );

    return mergePermissions(defaults, role.permissions);
}

function renderOpenCodeRole(config: HarnessConfig, role: Role, options: RenderOptions): string {
    const lines = [`description: ${yamlFrontValue(role.description)}`, "mode: primary"];
    const permissions = effectivePermissions(config, role, "opencode");

    if (permissions !== undefined) {
        const rules: Array<[string, string, string]> = [];

        for (const pattern of permissions.shell?.allow ?? []) {
            rules.push(["shell", pattern, "allow"]);
        }

        for (const pattern of permissions.shell?.deny ?? []) {
            rules.push(["shell", pattern, "deny"]);
        }

        if (permissions.external_directory !== undefined) {
            rules.push(["external_directory", "*", permissions.external_directory]);
        }

        if (permissions.edit !== undefined) {
            rules.push(["edit", "*", permissions.edit]);
        }

        if (rules.length > 0) {
            lines.push("permissions:");

            for (const [action, resource, effect] of rules) {
                lines.push(`  - action: ${action}`);
                lines.push(`    resource: ${JSON.stringify(resource)}`);
                lines.push(`    effect: ${effect}`);
            }
        }
    }

    return frontmatter(lines) + role.body + skillsNote(config, role.skills, options);
}

/** Render role Markdown files for a target harness. */
export function renderRoles(
    config: HarnessConfig,
    target: RoleTarget,
    options: RenderOptions,
): RenderResult {
    const warnings: string[] = [];
    const files: RenderedFile[] = [];
    const entries = Object.entries(config.roles).sort(([left], [right]) =>
        left.localeCompare(right),
    );

    for (const [name, role] of entries) {
        if (options.role !== undefined && options.role !== name) {
            continue;
        }

        if (role.only !== undefined && !role.only.includes(target)) {
            continue;
        }

        if (role.disabled_in.includes(target)) {
            continue;
        }

        let content: string;

        if (target === "omp") {
            content = renderOmpRole(config, name, role, options);
        } else if (target === "claude") {
            content = renderClaudeRole(config, name, role, options);
        } else if (target === "opencode") {
            content = renderOpenCodeRole(config, role, options);
        } else {
            content = renderPiRole(config, name, role, options, warnings);
        }

        if (!content.endsWith("\n")) {
            content += "\n";
        }

        files.push({ name: `${name}.md`, content });
    }

    return { files, warnings };
}

/** The skills manifest as JSON: names, sources (with `{repo}` filled when given), trust and scope. */
export function renderSkillsManifest(config: HarnessConfig, options: RenderOptions): RenderResult {
    const warnings: string[] = [];
    const skills = Object.entries(config.skills)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([name, skill]) => manifestEntry(name, skill, options, warnings));

    return {
        files: [
            jsonFile("skills.json", {
                schema_version: config.schema_version,
                skills,
                ...(config.retired_servers === undefined
                    ? {}
                    : { retired_servers: config.retired_servers }),
            }),
        ],
        warnings,
    };
}

function manifestEntry(
    name: string,
    skill: Skill,
    options: RenderOptions,
    warnings: string[],
): Record<string, unknown> {
    const source = substitute(skill.source, options);

    if (/\{(repo|python|harness)\}/.test(source)) {
        warnings.push(`skill ${JSON.stringify(name)}: source still has a substitution token`);
    }

    return {
        name,
        source,
        trust: skill.trust,
        scope: skill.scope,
        disabled_in: skill.disabled_in,
        ...(skill.description === undefined ? {} : { description: skill.description }),
    };
}

/** The canonical config as JSON (env references stay references; no secret value can appear). */
export function configToJson(config: HarnessConfig): string {
    return `${JSON.stringify(config, null, 2)}\n`;
}

export function thinkingValue(value: string): Thinking | undefined {
    return ["off", "minimal", "low", "medium", "high", "xhigh"].includes(value)
        ? (value as Thinking)
        : undefined;
}
