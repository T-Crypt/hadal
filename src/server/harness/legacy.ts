/**
 * Import a legacy `mcp-servers.json` (homelab's `servers`/`retired`, or HADAL's `mcpServers`) into the canonical
 * harness config. Env and header literals are refused: legacy files that carry secrets inline must be changed to
 * `{env: NAME}` or `"${NAME}"` references before they can be imported.
 */
import type { HarnessConfig } from "./schema.ts";
import { validateHarnessConfig, type ValidationResult } from "./schema.ts";

type Rec = Record<string, unknown>;

const SERVER_KEYS = [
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
    "enabled",
    "description",
    "why",
] as const;

function isRecord(value: unknown): value is Rec {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function referenceMap(
    raw: unknown,
    path: string,
    errors: string[],
): Record<string, unknown> | undefined {
    if (raw === undefined) {
        return undefined;
    }

    if (!isRecord(raw)) {
        errors.push(`${path}: must be a mapping`);

        return undefined;
    }

    const out: Record<string, unknown> = {};

    for (const [name, value] of Object.entries(raw)) {
        if (typeof value === "string") {
            if (/^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/.test(value)) {
                out[name] = value;
            } else {
                errors.push(
                    `${path}.${name}: inline values are not allowed; use {env: ${name}} or "\${${name}}"`,
                );
            }

            continue;
        }

        if (isRecord(value) && Object.keys(value).length === 1 && typeof value.env === "string") {
            out[name] = value;
            continue;
        }

        errors.push(`${path}.${name}: inline values are not allowed; use {env: ${name}}`);
    }

    return out;
}

/**
 * Convert a legacy file into a raw canonical config. `base` keeps its roles, skills, policies and metadata; its
 * `mcp_servers` are replaced by the legacy servers (the CLI can pass `{}` for a new config).
 */
export function legacyMcpToConfig(
    raw: unknown,
    source: string,
    base?: Partial<HarnessConfig>,
): ValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!isRecord(raw)) {
        return { errors: [`${source}: the top level must be a JSON object`], warnings };
    }

    const legacyServers = raw.servers ?? raw.mcpServers;
    const legacyRetired = raw.retired ?? raw.retired_servers;

    if (!isRecord(legacyServers)) {
        return {
            errors: [`${source}: needs a "servers" or "mcpServers" object of server entries`],
            warnings,
        };
    }

    const servers: Record<string, unknown> = {};

    for (const [name, value] of Object.entries(legacyServers)) {
        const path = `mcp_servers.${name}`;

        if (!isRecord(value)) {
            errors.push(`${path}: must be a mapping`);

            continue;
        }

        for (const key of Object.keys(value)) {
            if (!(SERVER_KEYS as readonly string[]).includes(key)) {
                errors.push(`${path}.${key}: unknown field in a legacy MCP server entry`);
            }
        }

        const entry: Record<string, unknown> = {};
        const copy = [
            "command",
            "args",
            "url",
            "cwd",
            "timeout",
            "platforms",
            "requires",
            "project",
        ] as const;

        for (const key of copy) {
            if (value[key] !== undefined) {
                entry[key] = value[key];
            }
        }

        if (value.disabled !== undefined) {
            entry.disabled = value.disabled;
        } else if (value.enabled === false) {
            entry.disabled = true;
        }

        if (value.disabled_in !== undefined) {
            entry.disabled_in = value.disabled_in;
        }

        const description = value.description ?? value.why;

        if (description !== undefined) {
            entry.description = description;
        }

        const env = referenceMap(value.env, `${path}.env`, errors);

        if (env !== undefined && Object.keys(env).length > 0) {
            entry.env = env;
        }

        const headers = referenceMap(value.headers, `${path}.headers`, errors);

        if (headers !== undefined && Object.keys(headers).length > 0) {
            entry.headers = headers;
        }

        servers[name] = entry;
    }

    let retired: Record<string, string> | undefined;

    if (legacyRetired !== undefined) {
        if (isRecord(legacyRetired)) {
            retired = {};

            for (const [name, reason] of Object.entries(legacyRetired)) {
                retired[name] = typeof reason === "string" ? reason : "";
            }
        } else {
            errors.push(`${source}: "retired" must be an object of names to reasons`);
        }
    }

    if (errors.length > 0) {
        return { errors, warnings };
    }

    const root: Record<string, unknown> = {
        schema_version: 1,
        roles: base?.roles ?? {},
        skills: base?.skills ?? {},
        mcp_servers: servers,
        ...(base?.metadata === undefined &&
        base?.defaults === undefined &&
        base?.policies === undefined
            ? { metadata: { source } }
            : {}),
    };

    if (base?.metadata !== undefined) {
        root.metadata = base.metadata;
    }

    if (base?.defaults !== undefined) {
        root.defaults = base.defaults;
    }

    if (base?.policies !== undefined) {
        root.policies = base.policies;
    }

    if (retired !== undefined && Object.keys(retired).length > 0) {
        root.retired_servers = retired;
    } else if (base?.retired_servers !== undefined) {
        root.retired_servers = base.retired_servers;
    }

    const checked = validateHarnessConfig(root, source);

    return {
        config: checked.config,
        errors: [...checked.errors],
        warnings: [...checked.warnings, ...warnings],
    };
}
