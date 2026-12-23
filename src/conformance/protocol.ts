/**
 * The OpenAI-compatible chat-completions protocol HADAL and llama-server use for tool calls: request construction,
 * non-streaming JSON and streaming SSE parsing, argument decoding, and bounded HTTP retries with a per-request
 * timeout. The runner never logs credentials; error text from an endpoint is redacted before it is kept.
 */
import { isPlainObject } from "./schema.ts";
import type { ChatMessage, ConformanceConfig, ConformanceTool, JsonValue } from "./types.ts";

/** Largest response body the runner will read, so a runaway endpoint cannot exhaust memory. */
export const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const RETRY_BASE_MS = 100;
const RETRY_MAX_MS = 1000;

export interface RawToolCall {
    id?: string;
    name: string;
    argumentsText?: string;
}

/** The model's first choice, normalized from a non-streaming response or an SSE stream. */
export interface ProtocolReply {
    toolCalls: RawToolCall[];
    content: string;
    thinking: string;
    refusal?: string;
    finishReason?: string;
}

export interface BuildRequestOptions {
    model: string;
    messages: ChatMessage[];
    tools: ConformanceTool[];
    stream: boolean;
    thinking: boolean;
    maxTokens?: number;
}

export class ConformanceRequestError extends Error {
    readonly transient: boolean;
    readonly status?: number;

    constructor(message: string, options: { transient?: boolean; status?: number } = {}) {
        super(message);
        this.name = "ConformanceRequestError";
        this.transient = options.transient ?? false;
        this.status = options.status;
    }
}

/** Normalize a base URL the way HADAL's custom providers do: an http(s) URL with no credentials or trailing slash. */
export function normalizeBaseUrl(raw: string): string {
    let url: URL;

    try {
        url = new URL(raw.trim());
    } catch {
        throw new Error("The base URL must be a full address, such as http://127.0.0.1:9090/v1.");
    }

    if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error("The base URL must start with http:// or https://.");
    }

    if (url.username !== "" || url.password !== "") {
        throw new Error("Put the API key in the environment, not in the base URL.");
    }

    if (url.search !== "" || url.hash !== "") {
        throw new Error("The base URL must not have a query string or fragment.");
    }

    return raw.trim().replace(/\/+$/, "");
}

export function completionsUrl(baseUrl: string): string {
    return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

/** Build the normal chat-completions body: function tools, `tool_choice: "auto"`, and optional llama.cpp thinking. */
export function buildChatRequest(options: BuildRequestOptions): Record<string, unknown> {
    const body: Record<string, unknown> = {
        model: options.model,
        messages: options.messages,
        tools: options.tools.map((tool) => ({
            type: "function",
            function: {
                name: tool.name,
                description: tool.description,
                parameters: tool.parameters,
            },
        })),
        tool_choice: "auto",
        stream: options.stream,
    };

    if (options.stream) {
        body.stream_options = { include_usage: true };
    }

    if (options.maxTokens !== undefined) {
        body.max_tokens = options.maxTokens;
    }

    if (options.thinking) {
        body.chat_template_kwargs = {
            enable_thinking: true,
            reasoning_effort: "medium",
        };
    }

    return body;
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        const cause = (error as { cause?: unknown }).cause;

        if (
            typeof cause === "object" &&
            cause !== null &&
            "message" in cause &&
            typeof cause.message === "string" &&
            !error.message.includes(cause.message)
        ) {
            return `${error.message} (${cause.message})`;
        }

        return error.message;
    }

    return String(error);
}

/** Make text safe for one line of output: redact a secret, collapse whitespace and cut it short. */
export function cleanText(text: string, secret?: string, max = 240): string {
    const redacted =
        secret === undefined || secret === "" ? text : text.split(secret).join("[redacted]");

    return redacted.replace(/\s+/g, " ").trim().slice(0, max);
}

function errorFromBody(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }

    if (isPlainObject(value)) {
        if (typeof value.message === "string") {
            return value.message;
        }

        if (typeof value.error === "string") {
            return value.error;
        }
    }

    return "";
}

function httpFailure(status: number, bodyText: string, secret?: string): ConformanceRequestError {
    let detail = "";

    try {
        const parsed: unknown = JSON.parse(bodyText);

        if (isPlainObject(parsed)) {
            detail = errorFromBody(parsed.error) || errorFromBody(parsed);
        }
    } catch {
        detail = "";
    }

    const text = cleanText(detail === "" ? bodyText : detail, secret, 240);

    return new ConformanceRequestError(`HTTP ${String(status)}${text === "" ? "" : `: ${text}`}`, {
        status,
        transient: status === 429 || status >= 500,
    });
}

function contentText(value: unknown): string {
    if (typeof value === "string") {
        return value;
    }

    if (!Array.isArray(value)) {
        return "";
    }

    return value
        .map((part) => {
            if (typeof part === "string") {
                return part;
            }

            if (isPlainObject(part) && typeof part.text === "string") {
                return part.text;
            }

            return "";
        })
        .join("");
}

function parseJsonCompletion(text: string): ProtocolReply {
    let parsed: unknown;

    try {
        parsed = JSON.parse(text);
    } catch (error) {
        throw new ConformanceRequestError(
            `endpoint returned invalid JSON: ${cleanText(errorMessage(error), undefined, 120)}`,
        );
    }

    if (!isPlainObject(parsed)) {
        throw new ConformanceRequestError("endpoint returned a JSON value that is not an object");
    }

    if (parsed.error !== undefined) {
        throw new ConformanceRequestError(
            `endpoint error: ${cleanText(errorFromBody(parsed.error) || errorFromBody(parsed), undefined, 240)}`,
        );
    }

    const choices = parsed.choices;

    if (!Array.isArray(choices) || choices.length === 0) {
        throw new ConformanceRequestError("response has no choices");
    }

    const choice: unknown = choices[0];

    if (!isPlainObject(choice)) {
        throw new ConformanceRequestError("response choice is not an object");
    }

    const message = choice.message;

    if (!isPlainObject(message)) {
        throw new ConformanceRequestError("response choice has no message");
    }

    const toolCalls: RawToolCall[] = [];

    if (message.tool_calls !== undefined && message.tool_calls !== null) {
        if (!Array.isArray(message.tool_calls)) {
            throw new ConformanceRequestError("response message.tool_calls is not an array");
        }

        for (const entry of message.tool_calls) {
            if (!isPlainObject(entry)) {
                toolCalls.push({ name: "" });

                continue;
            }

            const fn = isPlainObject(entry.function) ? entry.function : {};
            const name = typeof fn.name === "string" ? fn.name : "";
            const argumentsText = typeof fn.arguments === "string" ? fn.arguments : undefined;
            const id = typeof entry.id === "string" && entry.id !== "" ? entry.id : undefined;

            toolCalls.push({
                ...(id === undefined ? {} : { id }),
                name,
                ...(argumentsText === undefined ? {} : { argumentsText }),
            });
        }
    }

    const thinking =
        typeof message.reasoning_content === "string"
            ? message.reasoning_content
            : typeof message.reasoning === "string"
              ? message.reasoning
              : "";
    const refusal =
        typeof message.refusal === "string" && message.refusal !== "" ? message.refusal : undefined;
    const finishReason =
        typeof choice.finish_reason === "string" ? choice.finish_reason : undefined;

    return {
        toolCalls,
        content: contentText(message.content),
        thinking,
        ...(refusal === undefined ? {} : { refusal }),
        ...(finishReason === undefined ? {} : { finishReason }),
    };
}

interface StreamCall {
    id?: string;
    name: string;
    argumentsText?: string;
    badArguments: boolean;
}

function applyStreamChunk(
    chunk: unknown,
    state: {
        calls: Map<string, StreamCall>;
        content: string;
        thinking: string;
        refusal: string;
        finishReason: string | undefined;
        sawChoice: boolean;
        position: number;
    },
): void {
    if (!isPlainObject(chunk)) {
        throw new ConformanceRequestError("SSE event is not a JSON object");
    }

    if (chunk.error !== undefined) {
        throw new ConformanceRequestError(
            `endpoint error: ${cleanText(errorFromBody(chunk.error) || errorFromBody(chunk), undefined, 240)}`,
        );
    }

    if (!Array.isArray(chunk.choices) || chunk.choices.length === 0) {
        return;
    }

    const choice: unknown = chunk.choices[0];

    if (!isPlainObject(choice)) {
        throw new ConformanceRequestError("SSE choice is not an object");
    }

    state.sawChoice = true;

    if (typeof choice.finish_reason === "string") {
        state.finishReason = choice.finish_reason;
    }

    const part = isPlainObject(choice.delta)
        ? choice.delta
        : isPlainObject(choice.message)
          ? choice.message
          : undefined;

    if (part === undefined) {
        return;
    }

    if (typeof part.content === "string") {
        state.content += part.content;
    } else if (Array.isArray(part.content)) {
        state.content += contentText(part.content);
    }

    if (typeof part.reasoning_content === "string") {
        state.thinking += part.reasoning_content;
    } else if (typeof part.reasoning === "string") {
        state.thinking += part.reasoning;
    }

    if (typeof part.refusal === "string") {
        state.refusal += part.refusal;
    }

    if (!Array.isArray(part.tool_calls)) {
        return;
    }

    for (const item of part.tool_calls) {
        const position = state.position++;

        if (!isPlainObject(item)) {
            const key = `bad:${String(position)}`;

            state.calls.set(key, { name: "", badArguments: true });

            continue;
        }

        const index = typeof item.index === "number" ? item.index : undefined;
        const id = typeof item.id === "string" && item.id !== "" ? item.id : undefined;
        const key =
            index !== undefined
                ? `index:${String(index)}`
                : id !== undefined
                  ? `id:${id}`
                  : `position:${String(position)}`;
        let call = state.calls.get(key);

        if (call === undefined) {
            call = { name: "", badArguments: false };
            state.calls.set(key, call);
        }

        if (id !== undefined && call.id === undefined) {
            call.id = id;
        }

        if (isPlainObject(item.function)) {
            const fn = item.function;

            if (typeof fn.name === "string" && call.name === "") {
                call.name = fn.name;
            }

            if (typeof fn.arguments === "string") {
                call.argumentsText = (call.argumentsText ?? "") + fn.arguments;
            } else if (fn.arguments !== undefined && fn.arguments !== null) {
                call.badArguments = true;
            }
        }
    }
}

function parseStreamCompletion(text: string): ProtocolReply {
    const state = {
        calls: new Map<string, StreamCall>(),
        content: "",
        thinking: "",
        refusal: "",
        finishReason: undefined as string | undefined,
        sawChoice: false,
        position: 0,
    };

    let dataLines: string[] = [];
    let done = false;

    const flush = (): void => {
        if (dataLines.length === 0) {
            return;
        }

        const payload = dataLines.join("\n");

        dataLines = [];

        if (payload.trim() === "[DONE]") {
            done = true;

            return;
        }

        let chunk: unknown;

        try {
            chunk = JSON.parse(payload);
        } catch (error) {
            throw new ConformanceRequestError(
                `invalid JSON in SSE stream: ${cleanText(errorMessage(error), undefined, 120)}`,
            );
        }

        applyStreamChunk(chunk, state);
    };

    for (const rawLine of text.split(/\r?\n/)) {
        if (done) {
            break;
        }

        if (rawLine === "") {
            flush();

            continue;
        }

        if (rawLine.startsWith(":")) {
            continue;
        }

        if (rawLine.startsWith("data:")) {
            const value = rawLine.slice(5);

            dataLines.push(value.startsWith(" ") ? value.slice(1) : value);

            continue;
        }

        if (
            rawLine.startsWith("event:") ||
            rawLine.startsWith("id:") ||
            rawLine.startsWith("retry:")
        ) {
            continue;
        }
    }

    if (!done) {
        flush();
    }

    if (!state.sawChoice && state.calls.size === 0 && state.content === "") {
        throw new ConformanceRequestError("response stream had no choices");
    }

    const ordered = [...state.calls.entries()].sort(([left], [right]) => {
        const a = /^index:(\d+)$/.exec(left);
        const b = /^index:(\d+)$/.exec(right);

        if (a !== null && b !== null) {
            return Number(a[1]) - Number(b[1]);
        }

        return 0;
    });
    const toolCalls: RawToolCall[] = ordered.map(([, call]) => ({
        ...(call.id === undefined ? {} : { id: call.id }),
        name: call.name,
        ...(call.badArguments || call.argumentsText === undefined
            ? {}
            : { argumentsText: call.argumentsText }),
    }));

    return {
        toolCalls,
        content: state.content,
        thinking: state.thinking,
        ...(state.refusal === "" ? {} : { refusal: state.refusal }),
        ...(state.finishReason === undefined ? {} : { finishReason: state.finishReason }),
    };
}

/** Parse a non-streaming JSON or streaming SSE answer into the same normalized reply. */
export function parseChatResponse(
    bodyText: string,
    contentType: string | undefined,
    stream: boolean,
): ProtocolReply {
    const trimmed = bodyText.trim();

    if (trimmed === "") {
        throw new ConformanceRequestError("endpoint returned an empty response");
    }

    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        return parseJsonCompletion(trimmed);
    }

    if (
        stream ||
        (contentType ?? "").toLowerCase().includes("text/event-stream") ||
        /^\s*(?:data|event|id|retry|:)/m.test(bodyText)
    ) {
        return parseStreamCompletion(bodyText);
    }

    throw new ConformanceRequestError("endpoint returned neither JSON nor an SSE stream");
}

export interface ParsedArguments {
    args?: Record<string, JsonValue>;
    error?: string;
}

/** Decode a tool call's arguments string: it must be one JSON object, or the call counts as malformed. */
export function parseToolArguments(raw: string | undefined): ParsedArguments {
    if (raw === undefined) {
        return { error: "arguments are missing" };
    }

    if (raw.trim() === "") {
        return { error: "arguments are empty" };
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return { error: `invalid JSON (${cleanText(errorMessage(error), undefined, 100)})` };
    }

    if (!isPlainObject(parsed)) {
        const got = parsed === null ? "null" : Array.isArray(parsed) ? "an array" : typeof parsed;

        return { error: `arguments must be a JSON object, got ${got}` };
    }

    return { args: parsed as Record<string, JsonValue> };
}

interface HttpResponse {
    status: number;
    contentType: string;
    text: string;
}

async function readLimitedBody(response: Response): Promise<string> {
    if (response.body === null) {
        return "";
    }

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let size = 0;

    try {
        for (;;) {
            const { done, value } = await reader.read();

            if (done) {
                break;
            }

            if (value === undefined) {
                continue;
            }

            size += value.byteLength;

            if (size > MAX_RESPONSE_BYTES) {
                await reader.cancel().catch(() => {});

                throw new ConformanceRequestError(
                    `response body exceeded ${String(MAX_RESPONSE_BYTES)} bytes`,
                );
            }

            chunks.push(Buffer.from(value));
        }
    } finally {
        reader.releaseLock();
    }

    return Buffer.concat(chunks).toString("utf8");
}

async function requestOnce(
    url: string,
    body: string,
    config: ConformanceConfig,
): Promise<HttpResponse> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
    }, config.timeoutMs);

    const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: config.stream ? "text/event-stream" : "application/json",
    };

    if (config.apiKey !== undefined && config.apiKey !== "") {
        headers.authorization = `Bearer ${config.apiKey}`;
    }

    try {
        const response = await fetch(url, {
            method: "POST",
            headers,
            body,
            signal: controller.signal,
        });
        const text = await readLimitedBody(response);

        if (!response.ok) {
            throw httpFailure(response.status, text, config.apiKey);
        }

        return {
            status: response.status,
            contentType: response.headers.get("content-type") ?? "",
            text,
        };
    } catch (error) {
        if (error instanceof ConformanceRequestError) {
            throw error;
        }

        if (timedOut) {
            throw new ConformanceRequestError(
                `request timed out after ${String(config.timeoutMs)} ms`,
                { transient: true },
            );
        }

        throw new ConformanceRequestError(
            `request failed: ${cleanText(errorMessage(error), config.apiKey, 240)}`,
            { transient: true },
        );
    } finally {
        clearTimeout(timer);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function retryDelay(attempt: number): number {
    return Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS);
}

/**
 * Send one chat-completions request, retrying bounded transient failures (network, timeout, 429, 5xx) and parsing
 * the response. The per-attempt timeout covers the response body as well as its headers.
 */
export async function requestCompletion(
    config: ConformanceConfig,
    body: Record<string, unknown>,
): Promise<ProtocolReply> {
    const url = completionsUrl(config.baseUrl);
    const payload = JSON.stringify(body);
    let lastError: ConformanceRequestError | undefined;
    let attempts = 0;

    for (let attempt = 0; attempt <= config.retries; attempt++) {
        attempts++;

        try {
            const response = await requestOnce(url, payload, config);

            return parseChatResponse(response.text, response.contentType, config.stream);
        } catch (error) {
            const failure =
                error instanceof ConformanceRequestError
                    ? error
                    : new ConformanceRequestError(
                          `request failed: ${cleanText(errorMessage(error), config.apiKey, 240)}`,
                          { transient: true },
                      );

            lastError = failure;

            if (!failure.transient || attempt >= config.retries) {
                break;
            }

            await sleep(retryDelay(attempt));
        }
    }

    const message = cleanText(lastError?.message ?? "request failed", config.apiKey, 300);
    const attemptsNote = attempts > 1 ? ` (after ${String(attempts)} attempts)` : "";

    throw new ConformanceRequestError(`${message}${attemptsNote}`, {
        status: lastError?.status,
    });
}
