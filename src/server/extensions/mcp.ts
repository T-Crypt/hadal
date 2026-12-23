/**
 * MCP: HADAL uses tools from Model Context Protocol servers configured in `mcp-servers.json` in the data folder, or
 * in the MCP servers setting when that file is absent. It reads each server's tools and schemas live, keeps tools
 * through reconnects, and offers them through tool search and codemode. Calls are ordinary extension tool calls, so
 * hooks and approvals apply.
 */
import { readFileSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { harnessMcpConfig } from "../harness/mcp.ts";
import { HarnessConfigStore, HARNESS_FILE } from "../harness/store.ts";
import type { Context } from "@earendil-works/chord/context";
import {
    createMcpToolName,
    isMcpInputSchemaDeclarable,
    limitMcpContent,
    mcpNamespace,
    mcpServerSummary,
    McpClient,
    normalizeMcpInputSchema,
    StdioTransport,
    StreamableHttpTransport,
    toMcpModelContent,
    validateMcpServerConfig,
    type CallToolResult,
    type McpHttpServerConfig,
    type McpProtocolMode,
    type McpRequestOptions,
    type McpServerConfig,
    type McpStdioServerConfig,
    type McpSubscription,
    type Tool as McpServerTool,
    type McpTransport,
} from "@earendil-works/pi-mcp";
import {
    defineExtension,
    type Extension,
    type JsonObject,
    type ToolExecutionApi,
    type ToolExecutionResult,
    type ToolNamespace,
    type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ExtensionWeb, HadalHost } from "../host.ts";

const CONFIG_FILE = "mcp-servers.json";
const FIRST_RETRY_MS = 500;
const MAX_RETRY_MS = 30_000;
const DEFAULT_CONNECT_MS = 5_000;
const DEFAULT_REQUEST_MS = 30_000;
const RELOAD_DEBOUNCE_MS = 150;

type ServerSpec = {
    name: string;
    kind: "stdio" | "http";
    config: McpServerConfig & Record<string, unknown>;
    timeoutMs: number | undefined;
    description: string | undefined;
    protocol: McpProtocolMode | undefined;
};

type ServerState = {
    name: string;
    spec: ServerSpec;
    description: string | undefined;
    tools: McpServerTool[];
    instructions: string | undefined;
    client: McpClient | undefined;
    transport: McpTransport | undefined;
    ready: boolean;
    error: string | undefined;
    generation: number;
    retryMs: number;
    retryTimer: NodeJS.Timeout | undefined;
    subscription: McpSubscription | undefined;
};

type MutableExtension = { -readonly [K in keyof Extension]: Extension[K] };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeMessage(error: unknown): string {
    const text = error instanceof Error ? error.message : String(error);
    const flat = text.replace(/\s+/g, " ").trim();

    return (flat || (error instanceof Error ? error.name : "unknown error")).slice(0, 300);
}

type ParsedConfig = {
    servers: ServerSpec[];
    errors: string[];
    raw: Record<string, unknown>;
};

function parseConfig(text: string, source: string): ParsedConfig {
    let root: unknown;

    try {
        root = JSON.parse(text);
    } catch {
        return { servers: [], errors: [`${source} is not valid JSON.`], raw: {} };
    }

    if (!isRecord(root)) {
        return { servers: [], errors: [`${source} must be a JSON object.`], raw: {} };
    }

    const rawServers = root.mcpServers ?? root.servers;

    if (!isRecord(rawServers)) {
        return {
            servers: [],
            errors: [`${source} needs an "mcpServers" object of server entries.`],
            raw: {},
        };
    }

    const servers: ServerSpec[] = [];
    const errors: string[] = [];
    const namespaces = new Set<string>();

    for (const [name, raw] of Object.entries(rawServers)) {
        const checked = validateMcpServerConfig(name, raw);

        if (checked.kind === "invalid") {
            errors.push(checked.error);
            continue;
        }

        if (isRecord(raw) && raw.enabled === false) {
            continue;
        }

        const namespace = mcpNamespace(name);

        if (namespaces.has(namespace)) {
            errors.push(
                `MCP server "${name}": namespace ${namespace} is already used by another server; rename one.`,
            );
            continue;
        }

        namespaces.add(namespace);

        const config = checked.config as McpServerConfig & Record<string, unknown>;
        const seconds = isRecord(raw) ? raw.timeout : undefined;
        const timeoutMs =
            typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0
                ? Math.min(seconds, 3600) * 1000
                : undefined;
        const description =
            isRecord(raw) && typeof raw.description === "string" ? raw.description : undefined;
        const protocol =
            isRecord(raw) && raw.protocol === "2026-07-28" ? ("2026-07-28" as const) : undefined;

        servers.push({
            name,
            kind: checked.kind,
            config,
            timeoutMs,
            description,
            protocol,
        });
    }

    return { servers, errors, raw: rawServers };
}

export default async function createMcp(host: HadalHost, web: ExtensionWeb) {
    web.settings([
        {
            name: "servers",
            label: "MCP servers (JSON)",
            description:
                "A JSON object of mcpServers entries (command for stdio, or url for Streamable HTTP). Used when mcp-servers.json is absent from the data folder. Secrets stay on the server.",
            type: "text",
            secret: true,
            default: "",
        },
    ]);

    const stateByName = new Map<string, ServerState>();
    const assignedNames = new Map<string, string>();
    const harnessStore = new HarnessConfigStore({ dataDir: host.dataDir });
    const extension: MutableExtension = {
        name: "pocket-mcp",
        tools: [],
        namespaces: [],
    };
    let disposed = false;
    let applying: Promise<void> = Promise.resolve();
    let configTimer: NodeJS.Timeout | undefined;
    let watcher: FSWatcher | undefined;

    const refreshExtension = () => {
        if (disposed) {
            return;
        }

        const refresh = (host as Partial<HadalHost>).refreshExtension;

        if (typeof refresh === "function") {
            refresh.call(host, extension);
        }
    };

    const callServerTool = async (
        state: ServerState,
        toolName: string,
        args: Record<string, unknown>,
        context: Context,
    ): Promise<ToolExecutionResult> => {
        const client = state.client;

        if (client === undefined || !state.ready) {
            throw new Error(
                `MCP server "${state.name}" is unavailable${state.error === undefined ? "" : `: ${state.error}`}.`,
            );
        }

        let result: CallToolResult;

        try {
            const options: McpRequestOptions = {
                ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
                ...(state.spec.timeoutMs === undefined ? {} : { timeoutMs: state.spec.timeoutMs }),
            };

            result = await client.callTool(toolName, args as JsonObject, options);
        } catch (error) {
            throw new Error(
                `MCP server "${state.name}" failed to call ${toolName}: ${safeMessage(error)}`,
            );
        }

        const modelContent = await toMcpModelContent(state.name, result);
        const limited = await limitMcpContent(modelContent);

        return {
            output: limited.content as ToolExecutionResult["output"],
            ...(result.isError === true ? { isError: true } : {}),
        };
    };

    const updateTools = () => {
        const desired = new Set<string>();

        for (const state of stateByName.values()) {
            for (const tool of state.tools) {
                desired.add(`${state.name}\0${tool.name}`);
            }
        }

        for (const key of [...assignedNames.keys()]) {
            if (!desired.has(key)) {
                assignedNames.delete(key);
            }
        }

        const used = new Set<string>();

        for (const state of stateByName.values()) {
            for (const tool of state.tools) {
                const key = `${state.name}\0${tool.name}`;
                const kept = assignedNames.get(key);

                if (kept !== undefined && !used.has(kept)) {
                    used.add(kept);
                } else {
                    assignedNames.delete(key);
                }
            }
        }

        for (const state of stateByName.values()) {
            for (const tool of state.tools) {
                const key = `${state.name}\0${tool.name}`;

                if (assignedNames.has(key)) {
                    continue;
                }

                const name = createMcpToolName(state.name, tool.name, (candidate) =>
                    used.has(candidate),
                );

                assignedNames.set(key, name);
                used.add(name);
            }
        }

        const namespaces: ToolNamespace[] = [];
        const tools: ToolRegistration[] = [];

        for (const state of stateByName.values()) {
            const namespaceName = mcpNamespace(state.name);
            const summary =
                mcpServerSummary(state.description, state.instructions) ||
                `MCP server ${state.name}`;
            const namespace: ToolNamespace = {
                name: namespaceName,
                description: summary,
                ...(state.ready ? {} : { pending: true }),
            };

            namespaces.push(namespace);

            for (const mcpTool of state.tools) {
                const key = `${state.name}\0${mcpTool.name}`;
                const name = assignedNames.get(key);

                if (name === undefined) {
                    continue;
                }

                const declarable = isMcpInputSchemaDeclarable(mcpTool.inputSchema);
                const readOnly = mcpTool.annotations?.readOnlyHint === true;
                const registration = {
                    name,
                    description: mcpTool.description ?? mcpTool.title ?? mcpTool.name,
                    parameters: normalizeMcpInputSchema(mcpTool.inputSchema),
                    namespace,
                    deferred: true,
                    ...(declarable ? {} : { callers: ["tools"] as const }),
                    ...(readOnly ? { replay: "safe" as const } : {}),
                    execute: async (args: object, _api: ToolExecutionApi, context: Context) =>
                        callServerTool(
                            state,
                            mcpTool.name,
                            args as Record<string, unknown>,
                            context,
                        ),
                } as ToolRegistration;

                if (readOnly) {
                    (registration as unknown as Record<string, unknown>).annotations = {
                        readOnlyHint: true,
                    };
                }

                tools.push(registration);
            }
        }

        extension.tools = tools;
        extension.namespaces = namespaces;
        refreshExtension();
    };

    const scheduleReconnect = (state: ServerState) => {
        if (disposed || state.retryTimer !== undefined) {
            return;
        }

        const delay = state.retryMs;

        state.retryMs = Math.min(state.retryMs * 2, MAX_RETRY_MS);

        const timer = setTimeout(() => {
            state.retryTimer = undefined;

            if (disposed || stateByName.get(state.name) !== state) {
                return;
            }

            void connectServer(state);
        }, delay);

        timer.unref();
        state.retryTimer = timer;
    };

    const stopServer = async (state: ServerState): Promise<void> => {
        state.generation += 1;

        if (state.retryTimer !== undefined) {
            clearTimeout(state.retryTimer);
            state.retryTimer = undefined;
        }

        const subscription = state.subscription;

        state.subscription = undefined;

        if (subscription !== undefined) {
            try {
                subscription.close();
            } catch {
                // Closing a stream that already ended changes nothing.
            }
        }

        const client = state.client;

        state.client = undefined;
        state.transport = undefined;
        state.ready = false;

        if (client !== undefined) {
            try {
                await client.close();
            } catch {
                // Already closed.
            }
        }
    };

    const refreshServerTools = async (state: ServerState, generation: number) => {
        const client = state.client;

        if (client === undefined || generation !== state.generation) {
            return;
        }

        try {
            const listed = await client.listTools(
                state.spec.timeoutMs === undefined ? {} : { timeoutMs: state.spec.timeoutMs },
            );

            if (generation !== state.generation || state.client !== client) {
                return;
            }

            state.tools = listed;
            updateTools();
        } catch (error) {
            if (generation !== state.generation || disposed) {
                return;
            }

            host.notice(
                "warning",
                `MCP server "${state.name}" could not refresh its tools: ${safeMessage(error)}`,
            );
        }
    };

    const connectServer = async (state: ServerState): Promise<void> => {
        if (disposed || stateByName.get(state.name) !== state) {
            return;
        }

        const generation = state.generation + 1;

        state.generation = generation;

        if (state.retryTimer !== undefined) {
            clearTimeout(state.retryTimer);
            state.retryTimer = undefined;
        }

        let client: McpClient | undefined;
        let transport: McpTransport | undefined;

        try {
            const spec = state.spec;

            transport =
                spec.kind === "stdio"
                    ? new StdioTransport({
                          command: (spec.config as McpStdioServerConfig).command,
                          args: (spec.config as McpStdioServerConfig).args ?? [],
                          ...((spec.config as McpStdioServerConfig).cwd === undefined
                              ? {}
                              : { cwd: (spec.config as McpStdioServerConfig).cwd }),
                          ...((spec.config as McpStdioServerConfig).env === undefined
                              ? {}
                              : { env: (spec.config as McpStdioServerConfig).env }),
                      })
                    : new StreamableHttpTransport({
                          url: (spec.config as McpHttpServerConfig).url,
                          ...((spec.config as McpHttpServerConfig).headers === undefined
                              ? {}
                              : { headers: (spec.config as McpHttpServerConfig).headers }),
                      });

            client = new McpClient({
                name: "hadal",
                version: host.pocketVersion,
                title: "HADAL",
                ...(spec.protocol === undefined ? {} : { protocol: spec.protocol }),
                connectTimeoutMs: spec.timeoutMs ?? DEFAULT_CONNECT_MS,
                requestTimeoutMs: spec.timeoutMs ?? DEFAULT_REQUEST_MS,
            });

            client.onClose(() => {
                if (disposed || state.generation !== generation) {
                    return;
                }

                state.client = undefined;
                state.transport = undefined;
                state.ready = false;
                state.error = "connection closed";
                host.notice("warning", `MCP server "${state.name}" disconnected; reconnecting.`);
                updateTools();
                scheduleReconnect(state);
            });

            client.onNotification("notifications/tools/list_changed", () => {
                if (disposed || state.generation !== generation) {
                    return;
                }

                void refreshServerTools(state, generation);
            });

            await client.connect(transport);

            if (disposed || state.generation !== generation) {
                await client.close().catch(() => {});

                return;
            }

            const listed = await client.listTools(
                spec.timeoutMs === undefined ? {} : { timeoutMs: spec.timeoutMs },
            );

            if (disposed || state.generation !== generation) {
                await client.close().catch(() => {});

                return;
            }

            state.client = client;
            state.transport = transport;
            state.ready = true;
            state.error = undefined;
            state.retryMs = FIRST_RETRY_MS;
            state.tools = listed;
            state.instructions = client.instructions;
            state.subscription = undefined;

            if (
                client.protocolVersion === "2026-07-28" &&
                client.serverCapabilities?.tools?.listChanged === true
            ) {
                void client.listen({ toolsListChanged: true }).then(
                    (subscription) => {
                        if (
                            disposed ||
                            state.generation !== generation ||
                            state.client !== client
                        ) {
                            subscription.close();

                            return;
                        }

                        state.subscription = subscription;
                    },
                    () => {},
                );
            }

            updateTools();
        } catch (error) {
            if (disposed || state.generation !== generation) {
                return;
            }

            state.generation += 1;
            state.client = undefined;
            state.transport = undefined;
            state.ready = false;

            if (client !== undefined) {
                await client.close().catch(() => {});
            }

            const message = safeMessage(error);

            if (state.error !== message) {
                state.error = message;
                host.notice("warning", `MCP server "${state.name}" is unavailable: ${message}`);
            }

            updateTools();
            scheduleReconnect(state);
        }
    };

    const readConfig = (): { text?: string; source: string; error?: string } => {
        const file = join(host.dataDir, CONFIG_FILE);

        try {
            const text = readFileSync(file, "utf8");

            return text.trim() === "" ? { source: CONFIG_FILE } : { text, source: CONFIG_FILE };
        } catch (error) {
            const code = (error as { code?: string } | null)?.code;

            if (code !== "ENOENT") {
                return {
                    source: CONFIG_FILE,
                    error: `Could not read ${CONFIG_FILE}: ${safeMessage(error)}`,
                };
            }
        }

        const setting = web.setting("servers");

        if (typeof setting === "string" && setting.trim() !== "") {
            return { text: setting, source: "the MCP servers setting" };
        }

        return { source: CONFIG_FILE };
    };

    const applyConfig = (initial: boolean): Promise<void> => {
        const apply = async (): Promise<void> => {
            if (disposed) {
                return;
            }

            const source = readConfig();
            const harness = harnessMcpConfig(harnessStore);
            const legacy: ParsedConfig =
                source.text === undefined
                    ? { servers: [], errors: [], raw: {} }
                    : parseConfig(source.text, source.source);
            let final: ParsedConfig;

            if (source.text !== undefined && Object.keys(harness.servers).length > 0) {
                // harness.yaml entries merge under mcp-servers.json; the legacy file wins on the same name.
                final = parseConfig(
                    JSON.stringify({ mcpServers: { ...harness.servers, ...legacy.raw } }),
                    "harness.yaml and mcp-servers.json",
                );
            } else if (source.text !== undefined) {
                final = legacy;
            } else if (Object.keys(harness.servers).length > 0) {
                final = parseConfig(
                    JSON.stringify({ mcpServers: harness.servers }),
                    "harness.yaml",
                );
            } else {
                final = { servers: [], errors: [], raw: {} };
            }

            const messages = new Set<string>();

            if (source.error !== undefined) {
                messages.add(source.error);
            }

            for (const error of final.errors) {
                messages.add(error);
            }

            for (const error of harness.errors) {
                messages.add(error);
            }

            for (const warning of harness.warnings) {
                messages.add(warning);
            }

            for (const message of messages) {
                host.notice("warning", `MCP config: ${message}`);
            }

            const desired = new Map(final.servers.map((spec) => [spec.name, spec]));
            const removals: ServerState[] = [];
            const starts: ServerState[] = [];

            for (const [name, existing] of [...stateByName]) {
                const next = desired.get(name);

                if (next === undefined) {
                    stateByName.delete(name);
                    removals.push(existing);
                    continue;
                }

                if (JSON.stringify(existing.spec) === JSON.stringify(next)) {
                    desired.delete(name);
                    continue;
                }

                stateByName.delete(name);
                removals.push(existing);
            }

            await Promise.all(removals.map(stopServer));

            if (disposed) {
                return;
            }

            for (const [name, spec] of desired) {
                if (stateByName.has(name)) {
                    continue;
                }

                const state: ServerState = {
                    name,
                    spec,
                    description: spec.description,
                    tools: [],
                    instructions: undefined,
                    client: undefined,
                    transport: undefined,
                    ready: false,
                    error: undefined,
                    generation: 0,
                    retryMs: FIRST_RETRY_MS,
                    retryTimer: undefined,
                    subscription: undefined,
                };

                stateByName.set(name, state);
                starts.push(state);
            }

            updateTools();

            await Promise.all(starts.map(connectServer));

            if (initial && !disposed) {
                // The initial connection already updated the namespaces and tools.
                refreshExtension();
            }
        };

        applying = applying.then(apply, apply);

        return applying;
    };

    web.onDispose(
        web.onSettings(() => {
            if (!disposed) {
                void applyConfig(false);
            }
        }),
    );

    await applyConfig(true);

    try {
        watcher = watch(host.dataDir, (_event, filename) => {
            const base =
                filename === null
                    ? undefined
                    : (String(filename).split(/[\\/]/).pop() ?? String(filename));

            if (base !== undefined && base !== CONFIG_FILE && base !== HARNESS_FILE) {
                return;
            }

            clearTimeout(configTimer);
            configTimer = setTimeout(() => {
                configTimer = undefined;

                if (!disposed) {
                    void applyConfig(false);
                }
            }, RELOAD_DEBOUNCE_MS);
            configTimer.unref();
        });
        watcher.on("error", () => {});
    } catch (error) {
        host.notice("warning", `MCP config is not watched for changes: ${safeMessage(error)}`);
    }

    web.onDispose(async () => {
        disposed = true;

        if (configTimer !== undefined) {
            clearTimeout(configTimer);
            configTimer = undefined;
        }

        watcher?.close();
        watcher = undefined;

        const states = [...stateByName.values()];

        stateByName.clear();

        await Promise.all(states.map(stopServer));
    });

    return defineExtension(extension);
}
