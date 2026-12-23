/**
 * The canonical HADAL harness config schema (`harness.yaml`): roles, skills, MCP servers, permissions, and policies
 * that other harnesses render from. Validation is strict: unknown fields, inline secrets, wrong types and unknown
 * skill references are errors with a dotted path. `formatHarnessYaml` writes the same strict subset back.
 */

export const HARNESS_SCHEMA_VERSION = 1;

export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

export const THINKING_LEVELS: readonly Thinking[] = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
];

export const HARNESS_NAMES = [
    "hadal",
    "pi",
    "omp",
    "claude",
    "codex",
    "opencode",
    "empryo",
] as const;
export const PLATFORMS = ["linux", "windows", "darwin"] as const;

export type Platform = (typeof PLATFORMS)[number];

export type HarnessMetadata = {
    name?: string;
    description?: string;
    source?: string;
    revision?: string;
    updated?: string;
    generator?: string;
};

export type Permissions = {
    edit?: "allow" | "deny";
    shell?: { allow?: string[]; deny?: string[] };
    external_directory?: "allow" | "deny";
};

export type Role = {
    description: string;
    body: string;
    model?: string;
    provider?: string;
    thinking: Thinking;
    tools: Record<string, string[]>;
    permissions?: Permissions;
    skills: string[];
    autoload: string[];
    spawns: string[];
    only?: string[];
    disabled_in: string[];
};

export type SkillTrust = "trusted" | "project" | "untrusted";
export type SkillScope = "global" | "project" | "role";

export type Skill = {
    source: string;
    trust: SkillTrust;
    scope: SkillScope;
    description?: string;
    disabled_in: string[];
};

export type EnvRef = { env: string };

export type McpServer = {
    command?: string | Partial<Record<Platform, string>>;
    args?: string[] | Partial<Record<Platform, string[]>>;
    url?: string;
    env?: Record<string, EnvRef>;
    headers?: Record<string, EnvRef>;
    cwd?: string;
    timeout?: number;
    platforms?: Platform[];
    requires?: string;
    project?: string;
    disabled: boolean;
    disabled_in: string[];
    description?: string;
};

export type HarnessDefaults = {
    model?: string;
    provider?: string;
    thinking?: Thinking;
};

export type HarnessPolicies = {
    permissions?: Permissions;
    harnesses?: Record<string, Permissions>;
};

export type HarnessConfig = {
    schema_version: 1;
    metadata?: HarnessMetadata;
    defaults?: HarnessDefaults;
    policies?: HarnessPolicies;
    roles: Record<string, Role>;
    skills: Record<string, Skill>;
    mcp_servers: Record<string, McpServer>;
    retired_servers?: Record<string, string>;
};

export type ValidationResult = {
    config?: HarnessConfig;
    errors: string[];
    warnings: string[];
};

type Rec = Record<string, unknown>;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const HARNESS_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_REF = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/;

function isRecord(value: unknown): value is Rec {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unknownKeys(raw: Rec, allowed: readonly string[], path: string, errors: string[]): void {
    for (const key of Object.keys(raw)) {
        if (!allowed.includes(key)) {
            errors.push(`${path}.${key}: unknown field (allowed: ${allowed.join(", ")})`);
        }
    }
}

function text(
    value: unknown,
    path: string,
    errors: string[],
    options: { optional?: boolean; nonEmpty?: boolean; max?: number } = {},
): string | undefined {
    if (value === undefined) {
        if (options.optional !== false) {
            return undefined;
        }

        errors.push(`${path}: this field is required`);

        return undefined;
    }

    if (typeof value !== "string") {
        errors.push(`${path}: must be a string`);

        return undefined;
    }

    if (options.nonEmpty !== false && value.trim() === "") {
        errors.push(`${path}: must not be empty`);

        return undefined;
    }

    if (options.max !== undefined && value.length > options.max) {
        errors.push(`${path}: must be at most ${options.max} characters`);

        return undefined;
    }

    return value;
}

function stringList(
    value: unknown,
    path: string,
    errors: string[],
    itemCheck?: (item: string, where: string) => void,
): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }

    if (!Array.isArray(value)) {
        errors.push(`${path}: must be a list of strings`);

        return undefined;
    }

    const out: string[] = [];

    for (const [index, item] of value.entries()) {
        const where = `${path}[${index}]`;

        if (typeof item !== "string" || item.trim() === "") {
            errors.push(`${where}: must be a non-empty string`);
            continue;
        }

        itemCheck?.(item, where);
        out.push(item);
    }

    return out;
}

function harnessList(value: unknown, path: string, errors: string[]): string[] | undefined {
    return stringList(value, path, errors, (item, where) => {
        if (!HARNESS_NAME.test(item)) {
            errors.push(`${where}: ${JSON.stringify(item)} is not a harness name`);
        }
    });
}

function platformName(value: string): Platform | undefined {
    if (value === "macos") {
        return "darwin";
    }

    return (PLATFORMS as readonly string[]).includes(value) ? (value as Platform) : undefined;
}

function parsePermissions(raw: unknown, path: string, errors: string[]): Permissions | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping`);

        return undefined;
    }

    unknownKeys(raw, ["edit", "shell", "external_directory"], path, errors);
    const out: Permissions = {};

    const side = (value: unknown, where: string) => {
        if (value === undefined) {
            return undefined;
        }

        if (value !== "allow" && value !== "deny") {
            errors.push(`${where}: must be allow or deny`);

            return undefined;
        }

        return value;
    };

    const edit = side(raw.edit, `${path}.edit`);

    if (edit !== undefined) {
        out.edit = edit;
    }

    const external = side(raw.external_directory, `${path}.external_directory`);

    if (external !== undefined) {
        out.external_directory = external;
    }

    if (raw.shell !== undefined) {
        if (!isRecord(raw.shell)) {
            errors.push(`${path}.shell: must be a mapping`);
        } else {
            unknownKeys(raw.shell, ["allow", "deny"], `${path}.shell`, errors);
            const shell: { allow?: string[]; deny?: string[] } = {};
            const allow = stringList(raw.shell.allow, `${path}.shell.allow`, errors);

            if (allow !== undefined) {
                shell.allow = allow;
            }

            const deny = stringList(raw.shell.deny, `${path}.shell.deny`, errors);

            if (deny !== undefined) {
                shell.deny = deny;
            }

            out.shell = shell;
        }
    }

    return out;
}

function parseEnvMap(
    raw: unknown,
    path: string,
    errors: string[],
): Record<string, EnvRef> | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping of variable names to env references`);

        return undefined;
    }

    const out: Record<string, EnvRef> = {};

    for (const [name, value] of Object.entries(raw)) {
        const where = `${path}.${name}`;

        if (!ENV_NAME.test(name)) {
            errors.push(`${where}: ${JSON.stringify(name)} is not a variable name`);
            continue;
        }

        if (typeof value === "string") {
            const match = ENV_REF.exec(value);

            if (match === null) {
                errors.push(
                    `${where}: inline values are not allowed; use {env: ${name}} or "\${${name}}"`,
                );
                continue;
            }

            out[name] = { env: match[1]! };
            continue;
        }

        if (isRecord(value) && Object.keys(value).length === 1 && typeof value.env === "string") {
            const ref = value.env;

            if (!ENV_NAME.test(ref)) {
                errors.push(`${where}: ${JSON.stringify(ref)} is not a variable name`);
                continue;
            }

            out[name] = { env: ref };
            continue;
        }

        errors.push(`${where}: inline values are not allowed; use {env: NAME} or "\${NAME}"`);
    }

    return out;
}

function platformMap<T>(
    raw: unknown,
    path: string,
    errors: string[],
    parseValue: (value: unknown, where: string) => T | undefined,
): Partial<Record<Platform, T>> | undefined {
    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping by platform`);

        return undefined;
    }

    const out: Partial<Record<Platform, T>> = {};
    const before = errors.length;

    for (const [key, value] of Object.entries(raw)) {
        const platform = platformName(key);

        if (platform === undefined) {
            errors.push(`${path}.${key}: platform must be linux, windows, darwin or macos`);
            continue;
        }

        if (out[platform] !== undefined) {
            errors.push(`${path}: ${key} duplicates the ${platform} entry`);
            continue;
        }

        const parsed = parseValue(value, `${path}.${key}`);

        if (parsed !== undefined) {
            out[platform] = parsed;
        }
    }

    if (Object.keys(out).length === 0 && errors.length === before) {
        errors.push(`${path}: needs at least one platform entry`);
    }

    return out;
}

function parseCommandValue(value: unknown, where: string, errors: string[]): string | undefined {
    if (typeof value !== "string" || value.trim() === "") {
        errors.push(`${where}: must be a non-empty string`);

        return undefined;
    }

    return value;
}

function parseArgsValue(value: unknown, where: string, errors: string[]): string[] | undefined {
    return stringList(value, where, errors, (item, at) => {
        if (item.length === 0) {
            errors.push(`${at}: must not be empty`);
        }
    });
}

function parseMetadata(raw: unknown, errors: string[]): HarnessMetadata | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push("metadata: must be a mapping");

        return undefined;
    }

    const keys = ["name", "description", "source", "revision", "updated", "generator"] as const;

    unknownKeys(raw, keys, "metadata", errors);
    const out: HarnessMetadata = {};

    for (const key of keys) {
        const value = text(raw[key], `metadata.${key}`, errors, { max: 2000 });

        if (value !== undefined) {
            out[key] = value;
        }
    }

    return out;
}

function parseDefaults(raw: unknown, errors: string[]): HarnessDefaults | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push("defaults: must be a mapping");

        return undefined;
    }

    unknownKeys(raw, ["model", "provider", "thinking"], "defaults", errors);
    const out: HarnessDefaults = {};
    const model = text(raw.model, "defaults.model", errors);

    if (model !== undefined) {
        out.model = model;
    }

    const provider = text(raw.provider, "defaults.provider", errors);

    if (provider !== undefined) {
        out.provider = provider;
    }

    if (raw.thinking !== undefined) {
        if (
            typeof raw.thinking !== "string" ||
            !THINKING_LEVELS.includes(raw.thinking as Thinking)
        ) {
            errors.push(`defaults.thinking: must be one of ${THINKING_LEVELS.join(", ")}`);
        } else {
            out.thinking = raw.thinking as Thinking;
        }
    }

    return out;
}

function parsePolicies(raw: unknown, errors: string[]): HarnessPolicies | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push("policies: must be a mapping");

        return undefined;
    }

    unknownKeys(raw, ["permissions", "harnesses"], "policies", errors);
    const out: HarnessPolicies = {};
    const permissions = parsePermissions(raw.permissions, "policies.permissions", errors);

    if (permissions !== undefined) {
        out.permissions = permissions;
    }

    if (raw.harnesses !== undefined) {
        if (!isRecord(raw.harnesses)) {
            errors.push("policies.harnesses: must be a mapping by harness name");
        } else {
            const harnesses: Record<string, Permissions> = {};

            for (const [name, value] of Object.entries(raw.harnesses)) {
                if (!HARNESS_NAME.test(name)) {
                    errors.push(
                        `policies.harnesses.${name}: ${JSON.stringify(name)} is not a harness name`,
                    );
                    continue;
                }

                const parsed = parsePermissions(value, `policies.harnesses.${name}`, errors);

                if (parsed !== undefined) {
                    harnesses[name] = parsed;
                }
            }

            out.harnesses = harnesses;
        }
    }

    return out;
}

function parseTools(raw: unknown, path: string, errors: string[]): Record<string, string[]> {
    if (raw === undefined) {
        return {};
    }

    if (Array.isArray(raw)) {
        const list = stringList(raw, path, errors);

        return list === undefined ? {} : { default: list };
    }

    if (!isRecord(raw)) {
        errors.push(`${path}: must be a list of tools or a mapping by harness name`);

        return {};
    }

    const out: Record<string, string[]> = {};

    for (const [name, value] of Object.entries(raw)) {
        if (name !== "default" && !HARNESS_NAME.test(name)) {
            errors.push(`${path}.${name}: ${JSON.stringify(name)} is not a harness name`);
            continue;
        }

        const list = stringList(value, `${path}.${name}`, errors);

        if (list !== undefined) {
            out[name] = list;
        }
    }

    return out;
}

function parseRole(
    raw: unknown,
    path: string,
    errors: string[],
    defaultThinking: Thinking,
): Role | undefined {
    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping`);

        return undefined;
    }

    unknownKeys(
        raw,
        [
            "description",
            "body",
            "model",
            "provider",
            "thinking",
            "tools",
            "permissions",
            "skills",
            "autoload",
            "spawns",
            "only",
            "disabled_in",
        ],
        path,
        errors,
    );
    const description = text(raw.description, `${path}.description`, errors, {
        optional: false,
        max: 2000,
    });
    const body =
        raw.body === undefined ? "" : text(raw.body, `${path}.body`, errors, { nonEmpty: false });
    const model = text(raw.model, `${path}.model`, errors);
    const provider = text(raw.provider, `${path}.provider`, errors);
    let thinking: Thinking = defaultThinking;

    if (raw.thinking !== undefined) {
        if (
            typeof raw.thinking !== "string" ||
            !THINKING_LEVELS.includes(raw.thinking as Thinking)
        ) {
            errors.push(`${path}.thinking: must be one of ${THINKING_LEVELS.join(", ")}`);
        } else {
            thinking = raw.thinking as Thinking;
        }
    }

    const tools = parseTools(raw.tools, `${path}.tools`, errors);
    const permissions = parsePermissions(raw.permissions, `${path}.permissions`, errors);
    const skills = stringList(raw.skills, `${path}.skills`, errors) ?? [];
    const autoload = stringList(raw.autoload, `${path}.autoload`, errors) ?? [];
    const spawns = stringList(raw.spawns, `${path}.spawns`, errors) ?? [];
    const only = harnessList(raw.only, `${path}.only`, errors);
    const disabled_in = harnessList(raw.disabled_in, `${path}.disabled_in`, errors) ?? [];
    const role: Role = {
        description: description ?? "",
        body: body ?? "",
        thinking,
        tools,
        skills,
        autoload,
        spawns,
        disabled_in,
    };

    if (model !== undefined) {
        role.model = model;
    }

    if (provider !== undefined) {
        role.provider = provider;
    }

    if (permissions !== undefined) {
        role.permissions = permissions;
    }

    if (only !== undefined) {
        role.only = only;
    }

    return role;
}

function parseSkill(raw: unknown, path: string, errors: string[]): Skill | undefined {
    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping`);

        return undefined;
    }

    unknownKeys(raw, ["source", "trust", "scope", "description", "disabled_in"], path, errors);
    const source = text(raw.source, `${path}.source`, errors, { optional: false, max: 4096 });
    let trust: SkillTrust = "trusted";

    if (raw.trust !== undefined) {
        if (raw.trust !== "trusted" && raw.trust !== "project" && raw.trust !== "untrusted") {
            errors.push(`${path}.trust: must be trusted, project or untrusted`);
        } else {
            trust = raw.trust;
        }
    }

    let scope: SkillScope = "global";

    if (raw.scope !== undefined) {
        if (raw.scope !== "global" && raw.scope !== "project" && raw.scope !== "role") {
            errors.push(`${path}.scope: must be global, project or role`);
        } else {
            scope = raw.scope;
        }
    }

    const description = text(raw.description, `${path}.description`, errors, { max: 2000 });
    const disabled_in = harnessList(raw.disabled_in, `${path}.disabled_in`, errors) ?? [];
    const skill: Skill = { source: source ?? "", trust, scope, disabled_in };

    if (description !== undefined) {
        skill.description = description;
    }

    return source === undefined ? undefined : skill;
}

function parsePlatforms(raw: unknown, path: string, errors: string[]): Platform[] | undefined {
    if (raw === undefined) {
        return undefined;
    }

    const list = stringList(raw, path, errors);

    if (list === undefined) {
        return undefined;
    }

    const out: Platform[] = [];

    for (const [index, item] of list.entries()) {
        const platform = platformName(item);

        if (platform === undefined) {
            errors.push(`${path}[${index}]: platform must be linux, windows, darwin or macos`);
            continue;
        }

        if (!out.includes(platform)) {
            out.push(platform);
        }
    }

    return out;
}

function parseMcpServer(raw: unknown, path: string, errors: string[]): McpServer | undefined {
    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping`);

        return undefined;
    }

    unknownKeys(
        raw,
        [
            "command",
            "args",
            "url",
            "env",
            "headers",
            "cwd",
            "timeout",
            "platforms",
            "requires",
            "project",
            "disabled",
            "disabled_in",
            "description",
        ],
        path,
        errors,
    );
    let command: McpServer["command"];

    if (raw.command !== undefined) {
        if (typeof raw.command === "string") {
            command = parseCommandValue(raw.command, `${path}.command`, errors);
        } else if (isRecord(raw.command)) {
            command = platformMap(raw.command, `${path}.command`, errors, (item, where) =>
                parseCommandValue(item, where, errors),
            );
        } else {
            errors.push(`${path}.command: must be a string or a mapping by platform`);
        }
    }

    let args: McpServer["args"];

    if (raw.args !== undefined) {
        if (Array.isArray(raw.args)) {
            args = parseArgsValue(raw.args, `${path}.args`, errors);
        } else if (isRecord(raw.args)) {
            args = platformMap(raw.args, `${path}.args`, errors, (item, where) =>
                parseArgsValue(item, where, errors),
            );
        } else {
            errors.push(`${path}.args: must be a list of strings or a mapping by platform`);
        }
    }

    const url = text(raw.url, `${path}.url`, errors, { max: 2048 });

    if (url !== undefined && !/^https?:\/\//.test(url)) {
        errors.push(`${path}.url: must be an http:// or https:// address`);
    }

    const hasCommand = raw.command !== undefined;
    const hasUrl = raw.url !== undefined;

    if (hasCommand === hasUrl) {
        errors.push(`${path}: give exactly one of command or url`);
    }

    if (hasUrl && raw.args !== undefined) {
        errors.push(`${path}.args: args go with command, not url`);
    }

    const env = parseEnvMap(raw.env, `${path}.env`, errors);
    const headers = parseEnvMap(raw.headers, `${path}.headers`, errors);
    const cwd = text(raw.cwd, `${path}.cwd`, errors, { max: 4096 });
    let timeout: number | undefined;

    if (raw.timeout !== undefined) {
        if (
            typeof raw.timeout !== "number" ||
            !Number.isFinite(raw.timeout) ||
            raw.timeout < 0 ||
            raw.timeout > 86_400
        ) {
            errors.push(`${path}.timeout: must be a number of seconds from 0 to 86400`);
        } else {
            timeout = raw.timeout;
        }
    }

    const platforms = parsePlatforms(raw.platforms, `${path}.platforms`, errors);
    const requires = text(raw.requires, `${path}.requires`, errors, { max: 4096 });
    const project = text(raw.project, `${path}.project`, errors, { max: 200 });
    let disabled = false;

    if (raw.disabled !== undefined) {
        if (typeof raw.disabled !== "boolean") {
            errors.push(`${path}.disabled: must be true or false`);
        } else {
            disabled = raw.disabled;
        }
    }

    const disabled_in = harnessList(raw.disabled_in, `${path}.disabled_in`, errors) ?? [];
    const description = text(raw.description, `${path}.description`, errors, { max: 4000 });
    const server: McpServer = { disabled, disabled_in };

    if (command !== undefined) {
        server.command = command;
    }

    if (args !== undefined) {
        server.args = args;
    }

    if (url !== undefined) {
        server.url = url;
    }

    if (env !== undefined && Object.keys(env).length > 0) {
        server.env = env;
    }

    if (headers !== undefined && Object.keys(headers).length > 0) {
        server.headers = headers;
    }

    if (cwd !== undefined) {
        server.cwd = cwd;
    }

    if (timeout !== undefined) {
        server.timeout = timeout;
    }

    if (platforms !== undefined && platforms.length > 0) {
        server.platforms = platforms;
    }

    if (requires !== undefined) {
        server.requires = requires;
    }

    if (project !== undefined) {
        server.project = project;
    }

    if (description !== undefined) {
        server.description = description;
    }

    return server;
}

/** Validate a parsed or decoded value against the harness config schema, with safe defaults. */
export function validateHarnessConfig(raw: unknown, source = "harness config"): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!isRecord(raw)) {
        return { errors: [`${source}: the top level must be a mapping`], warnings };
    }

    unknownKeys(
        raw,
        [
            "schema_version",
            "metadata",
            "defaults",
            "policies",
            "roles",
            "skills",
            "mcp_servers",
            "retired_servers",
        ],
        source,
        errors,
    );

    if (raw.schema_version !== HARNESS_SCHEMA_VERSION) {
        errors.push(
            `${source}.schema_version: must be ${HARNESS_SCHEMA_VERSION} (found ${JSON.stringify(raw.schema_version)})`,
        );
    }

    const metadata = parseMetadata(raw.metadata, errors);
    const defaults = parseDefaults(raw.defaults, errors);
    const policies = parsePolicies(raw.policies, errors);
    const skills: Record<string, Skill> = {};
    const roles: Record<string, Role> = {};
    const mcp_servers: Record<string, McpServer> = {};
    let retired_servers: Record<string, string> | undefined;

    if (raw.skills !== undefined) {
        if (!isRecord(raw.skills)) {
            errors.push("skills: must be a mapping by skill name");
        } else {
            for (const [name, value] of Object.entries(raw.skills)) {
                if (!NAME.test(name)) {
                    errors.push(`skills.${name}: ${JSON.stringify(name)} is not a skill name`);
                    continue;
                }

                const parsed = parseSkill(value, `skills.${name}`, errors);

                if (parsed !== undefined) {
                    skills[name] = parsed;
                }
            }
        }
    }

    if (raw.roles !== undefined) {
        if (!isRecord(raw.roles)) {
            errors.push("roles: must be a mapping by role name");
        } else {
            for (const [name, value] of Object.entries(raw.roles)) {
                if (!NAME.test(name)) {
                    errors.push(`roles.${name}: ${JSON.stringify(name)} is not a role name`);
                    continue;
                }

                const parsed = parseRole(
                    value,
                    `roles.${name}`,
                    errors,
                    defaults?.thinking ?? "medium",
                );

                if (parsed !== undefined) {
                    if (parsed.model === undefined && defaults?.model !== undefined) {
                        parsed.model = defaults.model;
                    }

                    if (parsed.provider === undefined && defaults?.provider !== undefined) {
                        parsed.provider = defaults.provider;
                    }

                    roles[name] = parsed;
                }
            }
        }
    }

    for (const [name, role] of Object.entries(roles)) {
        for (const listName of ["skills", "autoload"] as const) {
            for (const [index, skill] of role[listName].entries()) {
                if (!Object.hasOwn(skills, skill)) {
                    errors.push(
                        `roles.${name}.${listName}[${index}]: unknown skill ${JSON.stringify(skill)}; declare it under skills`,
                    );
                }
            }
        }
    }

    if (raw.mcp_servers !== undefined) {
        if (!isRecord(raw.mcp_servers)) {
            errors.push("mcp_servers: must be a mapping by server name");
        } else {
            for (const [name, value] of Object.entries(raw.mcp_servers)) {
                if (!NAME.test(name)) {
                    errors.push(
                        `mcp_servers.${name}: ${JSON.stringify(name)} is not a server name`,
                    );
                    continue;
                }

                const parsed = parseMcpServer(value, `mcp_servers.${name}`, errors);

                if (parsed !== undefined) {
                    mcp_servers[name] = parsed;
                }
            }
        }
    }

    if (raw.retired_servers !== undefined) {
        if (!isRecord(raw.retired_servers)) {
            errors.push("retired_servers: must be a mapping of names to reasons");
        } else {
            retired_servers = {};

            for (const [name, value] of Object.entries(raw.retired_servers)) {
                if (!NAME.test(name)) {
                    errors.push(
                        `retired_servers.${name}: ${JSON.stringify(name)} is not a server name`,
                    );
                    continue;
                }

                const reason = text(value, `retired_servers.${name}`, errors, {
                    nonEmpty: false,
                    max: 4000,
                });

                if (reason !== undefined) {
                    retired_servers[name] = reason;
                }
            }
        }
    }

    if (errors.length > 0) {
        return { errors, warnings };
    }

    const config: HarnessConfig = {
        schema_version: 1,
        roles,
        skills,
        mcp_servers,
    };

    if (metadata !== undefined) {
        config.metadata = metadata;
    }

    if (defaults !== undefined) {
        config.defaults = defaults;
    }

    if (policies !== undefined) {
        config.policies = policies;
    }

    if (retired_servers !== undefined) {
        config.retired_servers = retired_servers;
    }

    return { config, errors, warnings };
}

// ─── YAML writer ────────────────────────────────────────────────────────

function plainSafe(value: string): boolean {
    if (value === "" || value !== value.trim()) {
        return false;
    }

    if (/^(true|false|null|~)$/i.test(value)) {
        return false;
    }

    if (/^[-+]?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)) {
        return false;
    }

    return /^[A-Za-z_][A-Za-z0-9_.@/-]*$/.test(value);
}

function scalar(value: string): string {
    return plainSafe(value) ? value : JSON.stringify(value);
}

function isMultiLine(value: string): boolean {
    return value.includes("\n");
}

function blockScalar(value: string, indent: number): { header: string; lines: string[] } {
    let header = "|-";

    if (value.endsWith("\n")) {
        header = value.endsWith("\n\n") ? "|+" : "|";
    }

    const trimmed = value.endsWith("\n") ? value.replace(/\n+$/, "") : value;
    const lines = trimmed
        .split("\n")
        .map((line) => (line === "" ? "" : `${" ".repeat(indent)}${line}`));

    return { header, lines };
}

function emitKey(key: string): string {
    return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) ? key : JSON.stringify(key);
}

function emitScalarValue(key: string, value: string, indent: number, out: string[]): void {
    if (isMultiLine(value)) {
        const block = blockScalar(value, indent + 2);

        out.push(`${" ".repeat(indent)}${emitKey(key)}: ${block.header}`);
        out.push(...block.lines);
    } else {
        out.push(`${" ".repeat(indent)}${emitKey(key)}: ${scalar(value)}`);
    }
}

function emitMap(
    map: Record<string, unknown>,
    indent: number,
    out: string[],
    order?: readonly string[],
): void {
    const keys = order
        ? [
              ...order.filter((key) => map[key] !== undefined),
              ...Object.keys(map).filter((key) => !order.includes(key)),
          ]
        : Object.keys(map);

    for (const key of keys) {
        const value = map[key];
        const pad = " ".repeat(indent);

        if (value === undefined) {
            continue;
        }

        if (typeof value === "string") {
            emitScalarValue(key, value, indent, out);
            continue;
        }

        if (typeof value === "number" || typeof value === "boolean") {
            out.push(`${pad}${emitKey(key)}: ${String(value)}`);
            continue;
        }

        if (Array.isArray(value)) {
            if (value.length === 0) {
                out.push(`${pad}${emitKey(key)}: []`);
                continue;
            }

            out.push(`${pad}${emitKey(key)}:`);

            for (const item of value) {
                if (typeof item === "string") {
                    if (isMultiLine(item)) {
                        const block = blockScalar(item, indent + 4);

                        out.push(`${" ".repeat(indent + 2)}- ${block.header}`);
                        out.push(...block.lines);
                    } else {
                        out.push(`${" ".repeat(indent + 2)}- ${scalar(item)}`);
                    }
                } else {
                    throw new Error("harness YAML writer: nested list items are not supported");
                }
            }

            continue;
        }

        if (isRecord(value)) {
            const entries = Object.entries(value).filter(([, each]) => each !== undefined);

            if (entries.length === 0) {
                out.push(`${pad}${emitKey(key)}: {}`);
                continue;
            }

            const flow =
                entries.length > 0 &&
                entries.every(([, each]) => typeof each === "string") &&
                entries.length <= 3 &&
                Object.keys(value).every((name) => name === "env");

            if (flow) {
                out.push(
                    `${pad}${emitKey(key)}: {${entries
                        .map(([name, each]) => `${emitKey(name)}: ${scalar(String(each))}`)
                        .join(", ")}}`,
                );
                continue;
            }

            out.push(`${pad}${emitKey(key)}:`);
            emitMap(value as Record<string, unknown>, indent + 2, out);
        }
    }
}

function roleToMap(role: Role): Record<string, unknown> {
    const map: Record<string, unknown> = {
        description: role.description,
    };

    if (role.body !== "") {
        map.body = role.body;
    }

    if (role.model !== undefined) {
        map.model = role.model;
    }

    if (role.provider !== undefined) {
        map.provider = role.provider;
    }

    map.thinking = role.thinking;
    map.tools = role.tools;

    if (role.permissions !== undefined) {
        map.permissions = role.permissions;
    }

    map.skills = role.skills;
    map.autoload = role.autoload;
    map.spawns = role.spawns;

    if (role.only !== undefined) {
        map.only = role.only;
    }

    map.disabled_in = role.disabled_in;

    return map;
}

/** Write the canonical config as the strict YAML subset the loader reads. */
export function formatHarnessYaml(config: HarnessConfig): string {
    const out: string[] = [];
    const root: Record<string, unknown> = { schema_version: config.schema_version };

    if (config.metadata !== undefined) {
        root.metadata = config.metadata;
    }

    if (config.defaults !== undefined) {
        root.defaults = config.defaults;
    }

    if (config.policies !== undefined) {
        root.policies = config.policies;
    }

    root.roles = Object.fromEntries(
        Object.entries(config.roles).map(([name, role]) => [name, roleToMap(role)]),
    );
    root.skills = config.skills;
    root.mcp_servers = config.mcp_servers;

    if (config.retired_servers !== undefined) {
        root.retired_servers = config.retired_servers;
    }

    emitMap(root, 0, out, [
        "schema_version",
        "metadata",
        "defaults",
        "policies",
        "roles",
        "skills",
        "mcp_servers",
        "retired_servers",
    ]);

    return `${out.join("\n")}\n`;
}
