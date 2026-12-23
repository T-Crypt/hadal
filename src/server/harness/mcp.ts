/**
 * HADAL's own MCP servers from `harness.yaml`: global entries only (no `project`), platform/requires/environment
 * filters applied, env references resolved from HADAL's environment and passed to pi-mcp in memory. Nothing here
 * logs or returns env values; warnings name variables only.
 */
import type { Platform } from "./schema.ts";
import { currentPlatform, hadalMcpEntries } from "./render.ts";
import type { HarnessConfigStore } from "./store.ts";

export type HarnessMcpOptions = {
    platform?: Platform;
    env?: NodeJS.ProcessEnv;
    repo?: string;
    python?: string;
};

export type HarnessMcpResult = {
    /** Raw `mcpServers` entries in HADAL's mcp-servers.json shape. */
    servers: Record<string, Record<string, unknown>>;
    errors: string[];
    warnings: string[];
};

export function harnessMcpConfig(
    store: HarnessConfigStore,
    options: HarnessMcpOptions = {},
): HarnessMcpResult {
    const snapshot = store.snapshot();

    if (!snapshot.exists) {
        return { servers: {}, errors: [], warnings: [] };
    }

    if (snapshot.config === undefined) {
        return { servers: {}, errors: snapshot.errors, warnings: snapshot.warnings };
    }

    const env = options.env ?? process.env;
    const result = hadalMcpEntries(snapshot.config, {
        harness: "hadal",
        platform: options.platform ?? currentPlatform(),
        env,
        repo: options.repo ?? env.HADAL_HARNESS_REPO ?? process.cwd(),
        python: options.python ?? env.HADAL_HARNESS_PYTHON ?? "python3",
        resolveEnv: true,
    });

    return {
        servers: result.entries,
        errors: [...snapshot.errors],
        warnings: [...snapshot.warnings, ...result.warnings],
    };
}
