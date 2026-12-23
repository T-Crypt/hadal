// Localhost mock OpenAI chat-completions fixtures for the conformance tests. No external network and no model is
// loaded: each request is answered from the scenario definitions, or by the configured partial-failure overrides.
import {
    createServer,
    type IncomingHttpHeaders,
    type Server,
    type ServerResponse,
} from "node:http";
import { SCENARIOS } from "../../src/conformance/scenarios.ts";
import type {
    ArgMatcher,
    ConformanceScenario,
    ExpectedCall,
    JsonObject,
    JsonValue,
} from "../../src/conformance/types.ts";

export interface FixtureCall {
    name: string;
    /** A JSON object serialized into arguments, or a raw string (which can be malformed JSON on purpose). */
    arguments: JsonObject | string;
}

export interface FixtureReply {
    calls: FixtureCall[];
    content?: string;
    refusal?: string;
    reasoning?: boolean;
}

export type FixtureOverride = (
    scenario: ConformanceScenario,
    turn: number,
    defaults: FixtureCall[],
) => FixtureReply | undefined;

export interface MockRequestRecord {
    body: Record<string, unknown>;
    headers: IncomingHttpHeaders;
}

export interface MockModel {
    url: string;
    baseUrl: string;
    requests: MockRequestRecord[];
    maxActive(): number;
    close(): Promise<void>;
}

export interface MockModelOptions {
    scenarios?: readonly ConformanceScenario[];
    override?: FixtureOverride;
    delayMs?: number | ((scenario: ConformanceScenario, turn: number) => number);
}

export function concreteMatcher(matcher: ArgMatcher): JsonValue {
    if (matcher.match === "exact" || matcher.match === "collapsed") {
        return matcher.value;
    }

    throw new Error(`A fixture cannot build a concrete value for a ${matcher.match} matcher.`);
}

export function concreteArgs(call: ExpectedCall): JsonObject {
    const args: JsonObject = {};

    for (const [field, matcher] of Object.entries(call.args ?? {})) {
        args[field] = concreteMatcher(matcher);
    }

    return args;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function firstUserPrompt(messages: unknown): string | undefined {
    if (!Array.isArray(messages)) {
        return undefined;
    }

    for (const message of messages) {
        if (isRecord(message) && message.role === "user" && typeof message.content === "string") {
            return message.content;
        }
    }

    return undefined;
}

function assistantTurnCount(messages: unknown): number {
    if (!Array.isArray(messages)) {
        return 0;
    }

    return messages.filter(
        (message) =>
            isRecord(message) &&
            message.role === "assistant" &&
            Array.isArray(message.tool_calls) &&
            message.tool_calls.length > 0,
    ).length;
}

function argumentsText(call: FixtureCall): string {
    return typeof call.arguments === "string" ? call.arguments : JSON.stringify(call.arguments);
}

function toolCallPayloads(scenario: ConformanceScenario, turn: number, calls: FixtureCall[]) {
    return calls.map((call, index) => ({
        id: `call_${scenario.id}_${String(turn)}_${String(index)}`,
        type: "function",
        function: {
            name: call.name,
            arguments: argumentsText(call),
        },
    }));
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
    const text = JSON.stringify(body);

    response.writeHead(status, {
        "content-type": "application/json",
        "content-length": Buffer.byteLength(text),
    });
    response.end(text);
}

function sendCompletion(
    response: ServerResponse,
    scenario: ConformanceScenario,
    turn: number,
    model: string,
    reply: FixtureReply,
): void {
    const calls = toolCallPayloads(scenario, turn, reply.calls);
    const message: Record<string, unknown> = {
        role: "assistant",
        content: reply.calls.length === 0 ? (reply.content ?? "") : null,
    };

    if (reply.refusal !== undefined) {
        message.refusal = reply.refusal;
    }

    if (reply.reasoning === true) {
        message.reasoning_content = `Considering ${scenario.id} before the call.`;
    }

    if (calls.length > 0) {
        message.tool_calls = calls;
    }

    sendJson(response, 200, {
        id: `chatcmpl-${scenario.id}-${String(turn)}`,
        object: "chat.completion",
        created: 0,
        model,
        choices: [
            {
                index: 0,
                message,
                finish_reason: calls.length > 0 ? "tool_calls" : "stop",
            },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
}

function sse(response: ServerResponse, payload: unknown): void {
    response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function sseDelta(response: ServerResponse, delta: Record<string, unknown>): void {
    sse(response, {
        id: "chatcmpl-stream",
        object: "chat.completion.chunk",
        created: 0,
        choices: [{ index: 0, delta, finish_reason: null }],
    });
}

function sendStream(
    response: ServerResponse,
    scenario: ConformanceScenario,
    turn: number,
    model: string,
    reply: FixtureReply,
): void {
    const calls = toolCallPayloads(scenario, turn, reply.calls);

    response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
    });
    // An SSE comment exercises the parser's keep-alive handling.
    response.write(": keep-alive\n\n");

    if (reply.reasoning === true) {
        sseDelta(response, { role: "assistant", reasoning_content: `Considering ${scenario.id} ` });
        sseDelta(response, { reasoning_content: "before the call." });
    }

    if (reply.refusal !== undefined) {
        sseDelta(response, { role: "assistant", refusal: reply.refusal });
    }

    if (calls.length === 0) {
        if ((reply.content ?? "") !== "") {
            sseDelta(response, { role: "assistant", content: reply.content });
        }
    } else {
        for (const [index, call] of calls.entries()) {
            const text = call.function.arguments;
            const cut =
                text.length <= 2 ? Math.max(1, text.length - 1) : Math.floor(text.length / 2);

            sseDelta(response, {
                role: index === 0 ? "assistant" : undefined,
                tool_calls: [
                    {
                        index,
                        id: call.id,
                        type: "function",
                        function: { name: call.function.name, arguments: text.slice(0, cut) },
                    },
                ],
            });

            if (cut < text.length) {
                sseDelta(response, {
                    tool_calls: [{ index, function: { arguments: text.slice(cut) } }],
                });
            }
        }
    }

    sse(response, {
        id: "chatcmpl-stream",
        object: "chat.completion.chunk",
        created: 0,
        model,
        choices: [
            {
                index: 0,
                delta: {},
                finish_reason: calls.length > 0 ? "tool_calls" : "stop",
            },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    });
    response.write("data: [DONE]\n\n");
    response.end();
}

/** Start a localhost OpenAI-compatible mock that answers the conformance scenarios from their expectations. */
export async function startMockModel(options: MockModelOptions = {}): Promise<MockModel> {
    const scenarios = options.scenarios ?? SCENARIOS;
    const byPrompt = new Map<string, ConformanceScenario>();

    for (const scenario of scenarios) {
        const prompt = firstUserPrompt(scenario.messages);

        if (prompt !== undefined) {
            byPrompt.set(prompt, scenario);
        }
    }

    const requests: MockRequestRecord[] = [];
    let active = 0;
    let maxActive = 0;

    const server: Server = createServer((request, response) => {
        void (async () => {
            active++;
            maxActive = Math.max(maxActive, active);

            try {
                if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
                    sendJson(response, 404, {
                        error: {
                            message: `not found: ${request.method ?? ""} ${request.url ?? ""}`,
                        },
                    });

                    return;
                }

                const chunks: Buffer[] = [];

                for await (const chunk of request as AsyncIterable<Buffer>) {
                    chunks.push(chunk);
                }

                let body: Record<string, unknown>;

                try {
                    body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<
                        string,
                        unknown
                    >;
                } catch {
                    sendJson(response, 400, { error: { message: "request body is not JSON" } });

                    return;
                }

                requests.push({ body, headers: { ...request.headers } });

                const prompt = firstUserPrompt(body.messages);
                const scenario = prompt === undefined ? undefined : byPrompt.get(prompt);

                if (scenario === undefined) {
                    sendJson(response, 400, {
                        error: { message: "unknown conformance scenario prompt" },
                    });

                    return;
                }

                const turn = assistantTurnCount(body.messages);
                const expectedTurn = scenario.turns[turn];

                if (expectedTurn === undefined) {
                    sendJson(response, 400, { error: { message: "too many turns for scenario" } });

                    return;
                }

                const defaults: FixtureCall[] = expectedTurn.expected.map((expected) => ({
                    name: expected.name,
                    arguments: concreteArgs(expected),
                }));
                const override = options.override?.(scenario, turn, defaults);
                const reply: FixtureReply =
                    override ??
                    ({
                        calls: defaults,
                        ...(scenario.category === "thinking" ? { reasoning: true } : {}),
                    } satisfies FixtureReply);

                const delay =
                    typeof options.delayMs === "function"
                        ? options.delayMs(scenario, turn)
                        : (options.delayMs ?? 0);

                if (delay > 0) {
                    await sleep(delay);
                }

                const model = typeof body.model === "string" ? body.model : "mock-model";

                if (body.stream === true) {
                    sendStream(response, scenario, turn, model, reply);
                } else {
                    sendCompletion(response, scenario, turn, model, reply);
                }
            } catch {
                if (!response.headersSent) {
                    sendJson(response, 500, { error: { message: "test fixture failed" } });
                } else if (!response.writableEnded) {
                    response.end();
                }
            } finally {
                active--;
            }
        })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    const url = `http://127.0.0.1:${String(port)}`;

    return {
        url,
        baseUrl: `${url}/v1`,
        requests,
        maxActive: () => maxActive,
        close: async () => {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

/** Overrides for the partial fixture: five scenarios fail in different ways, one with malformed JSON arguments. */
export const partialOverride: FixtureOverride = (scenario, turn, defaults) => {
    if (scenario.id === "single-read-line-range" && turn === 0) {
        return {
            calls: [
                {
                    name: "read_file",
                    arguments: { path: "/srv/app/config.yaml", start_line: 10, end_line: 24 },
                },
            ],
        };
    }

    if (scenario.id === "nested-http-headers-body" && turn === 0) {
        return { calls: [{ name: "http_request", arguments: '{"method": "POST",' }] };
    }

    if (scenario.id === "parallel-read-two-files" && turn === 0) {
        return { calls: [defaults[0]!] };
    }

    if (scenario.id === "unicode-read-path" && turn === 0) {
        return {
            calls: [
                {
                    name: "read_files",
                    arguments: concreteArgs(scenario.turns[0]!.expected[0]!),
                },
            ],
        };
    }

    if (scenario.id === "recovery-timeout-retry" && turn === 1) {
        return { calls: [], content: "Stopped after the timeout." };
    }

    return undefined;
};
