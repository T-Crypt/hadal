/**
 * The ACP v1 shapes HADAL sends and accepts: protocol and method names, prompt content blocks, tool call kinds, titles
 * and locations, and the text mapping between ACP content blocks and a HADAL message. Values follow the stable
 * `@agentclientprotocol/sdk` v1 schema (protocol version 1, newline-delimited JSON-RPC 2.0).
 */
import { isAbsolute, resolve } from "node:path";
import { RpcError } from "./jsonrpc.ts";

export const ACP_PROTOCOL_VERSION = 1;

export const ACP_METHODS = {
    initialize: "initialize",
    authenticate: "authenticate",
    sessionNew: "session/new",
    sessionLoad: "session/load",
    sessionResume: "session/resume",
    sessionList: "session/list",
    sessionPrompt: "session/prompt",
    sessionCancel: "session/cancel",
    sessionClose: "session/close",
    sessionUpdate: "session/update",
    sessionRequestPermission: "session/request_permission",
    cancelRequest: "$/cancel_request",
} as const;

export type StopReason = "end_turn" | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled";

export type ToolKind =
    | "read"
    | "edit"
    | "delete"
    | "move"
    | "search"
    | "execute"
    | "think"
    | "fetch"
    | "switch_mode"
    | "other";

export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

export interface ToolLocation {
    path: string;
    line?: number;
}

export interface ToolTextContent {
    type: "content";
    content: { type: "text"; text: string };
}

export interface PermissionOption {
    optionId: string;
    name: string;
    kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
}

export const PERMISSION_OPTIONS: readonly PermissionOption[] = [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
];

/** A params value that must be an object (not null, not an array). */
export function paramsObject(params: unknown, method: string): Record<string, unknown> {
    if (typeof params !== "object" || params === null || Array.isArray(params)) {
        throw new RpcError(-32602, `${method}: params must be an object`);
    }

    return params as Record<string, unknown>;
}

/** A required string parameter, such as sessionId or cwd. */
export function requiredString(
    params: Record<string, unknown>,
    name: string,
    method: string,
): string {
    const value = params[name];

    if (typeof value !== "string" || value === "") {
        throw new RpcError(-32602, `${method}: ${name} must be a non-empty string`);
    }

    return value;
}

/** An absolute working directory parameter. */
export function absoluteCwd(params: Record<string, unknown>, method: string): string {
    const cwd = requiredString(params, "cwd", method);

    if (!isAbsolute(cwd)) {
        throw new RpcError(-32602, `${method}: cwd must be an absolute path`);
    }

    return resolve(cwd);
}

/**
 * Reject ACP capabilities HADAL cannot honour instead of silently dropping them: client MCP servers, additional
 * workspace roots, system prompt overrides, and session config options. Each error names the unsupported input.
 */
export function rejectUnsupportedSessionOptions(
    params: Record<string, unknown>,
    method: string,
): void {
    if (params.mcpServers !== undefined && params.mcpServers !== null) {
        if (!Array.isArray(params.mcpServers)) {
            throw new RpcError(-32602, `${method}: mcpServers must be a list`);
        }

        if (params.mcpServers.length > 0) {
            throw new RpcError(
                -32602,
                `${method}: HADAL ACP does not attach client MCP servers; configure MCP servers in HADAL`,
            );
        }
    }

    if (
        params.additionalDirectories !== undefined &&
        params.additionalDirectories !== null &&
        (!Array.isArray(params.additionalDirectories) || params.additionalDirectories.length > 0)
    ) {
        throw new RpcError(-32602, `${method}: HADAL ACP does not support additionalDirectories`);
    }

    if (params.systemPrompt !== undefined && params.systemPrompt !== null) {
        throw new RpcError(-32602, `${method}: HADAL ACP does not support a client systemPrompt`);
    }

    if (
        params.configOptions !== undefined &&
        params.configOptions !== null &&
        (!Array.isArray(params.configOptions) || params.configOptions.length > 0)
    ) {
        throw new RpcError(-32602, `${method}: HADAL ACP does not support configOptions`);
    }
}

/**
 * A prompt's content blocks as one HADAL message. Text blocks are joined with a newline. A resource_link becomes a
 * text reference, which is the baseline support ACP asks for; image, audio, embedded resource and unknown blocks are
 * refused clearly rather than dropped.
 */
export function promptToText(raw: unknown): string {
    if (!Array.isArray(raw)) {
        throw new RpcError(-32602, "session/prompt: prompt must be a list of content blocks");
    }

    if (raw.length === 0) {
        throw new RpcError(-32602, "session/prompt: prompt is empty");
    }

    const pieces: string[] = [];

    for (const block of raw) {
        if (typeof block !== "object" || block === null) {
            throw new RpcError(-32602, "session/prompt: each content block must be an object");
        }

        const value = block as Record<string, unknown>;

        if (value.type === "text") {
            if (typeof value.text !== "string") {
                throw new RpcError(-32602, "session/prompt: a text block needs text");
            }

            pieces.push(value.text);
        } else if (value.type === "resource_link") {
            if (typeof value.name !== "string" || typeof value.uri !== "string") {
                throw new RpcError(
                    -32602,
                    "session/prompt: a resource_link block needs name and uri",
                );
            }

            pieces.push(`[resource: ${value.name} <${value.uri}>]`);
        } else if (typeof value.type === "string") {
            throw new RpcError(
                -32602,
                `session/prompt: HADAL ACP does not support "${value.type}" prompt content blocks`,
            );
        } else {
            throw new RpcError(-32602, "session/prompt: a content block needs a type");
        }
    }

    const text = pieces.join("\n");

    if (text.trim() === "") {
        throw new RpcError(-32602, "session/prompt: prompt has no text");
    }

    return text;
}

/** One line of text, without control characters, at most `max` characters. */
export function oneLine(text: string, max = 120): string {
    const flat = text
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** The ACP tool kind for a HADAL tool name. */
export function toolKind(name: string): ToolKind {
    const tool = name.toLowerCase();

    if (tool === "read" || tool === "read_file" || tool === "ls" || tool === "list") {
        return "read";
    }

    if (
        tool === "write" ||
        tool === "edit" ||
        tool === "apply_patch" ||
        tool === "anchored_edit" ||
        tool === "write_file" ||
        tool === "edit_file"
    ) {
        return "edit";
    }

    if (tool === "remove" || tool === "delete" || tool === "rm") {
        return "delete";
    }

    if (tool === "move" || tool === "rename") {
        return "move";
    }

    if (tool === "grep" || tool === "glob" || tool === "search" || tool === "find") {
        return "search";
    }

    if (
        tool === "bash" ||
        tool === "shell" ||
        tool === "execute" ||
        tool === "command" ||
        tool === "codemode"
    ) {
        return "execute";
    }

    if (
        tool === "web" ||
        tool === "webfetch" ||
        tool === "web_search" ||
        tool === "fetch" ||
        tool.startsWith("web_")
    ) {
        return "fetch";
    }

    if (tool === "think" || tool === "todo" || tool === "plan") {
        return "think";
    }

    return "other";
}

/** A short human-readable title for a tool call, from its name and arguments. */
export function toolTitle(name: string, args: unknown): string {
    const input =
        typeof args === "object" && args !== null && !Array.isArray(args)
            ? (args as Record<string, unknown>)
            : {};
    let subject: string | undefined;

    for (const key of ["command", "path", "url", "query", "pattern", "code", "name", "text"]) {
        const value = input[key];

        if (typeof value === "string" && value.trim() !== "") {
            subject = oneLine(value, 96);

            break;
        }
    }

    return oneLine(subject === undefined ? name : `${name}: ${subject}`, 120);
}

/** File locations a tool call touches, as absolute paths for the editor to follow. */
export function toolLocations(name: string, args: unknown, cwd: string): ToolLocation[] {
    if (!["read", "write", "edit", "write_file", "edit_file", "read_file"].includes(name)) {
        return [];
    }

    if (typeof args !== "object" || args === null || Array.isArray(args)) {
        return [];
    }

    const path = (args as Record<string, unknown>).path;

    if (typeof path !== "string" || path === "") {
        return [];
    }

    return [{ path: isAbsolute(path) ? path : resolve(cwd, path) }];
}

/** Whether a live HADAL tool slot maps to a running ACP status. */
export function liveToolInProgress(status: string): boolean {
    return status === "running" || status === "waiting" || status === "sleeping";
}
