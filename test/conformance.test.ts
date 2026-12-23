// Tool-call conformance suite tests: scenario catalog integrity, the OpenAI request/response protocol, the full
// fixture (100%) and partial fixture (87.5%), malformed and HTTP-error handling, thresholds, JSON output and the CLI.
// Everything uses localhost mock servers; no model is loaded and no external network is contacted.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
    createServer,
    type IncomingHttpHeaders,
    type IncomingMessage,
    type ServerResponse,
} from "node:http";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import {
    CliUsageError,
    HELP,
    parseCliArgs,
    resolveConfig,
    runCli,
} from "../src/conformance/cli.ts";
import {
    buildChatRequest,
    cleanText,
    completionsUrl,
    errorMessage,
    normalizeBaseUrl,
    parseChatResponse,
    parseToolArguments,
} from "../src/conformance/protocol.ts";
import { formatReport, runConformance, runScenario } from "../src/conformance/runner.ts";
import {
    brief,
    collapsed,
    contains,
    deepEqual,
    describeMatcher,
    exact,
    matchArg,
    normalizeWhitespace,
    pattern,
    validateSchema,
} from "../src/conformance/schema.ts";
import { SCENARIOS } from "../src/conformance/scenarios.ts";
import { TOOLS, toolsFor } from "../src/conformance/tools.ts";
import {
    CONFORMANCE_CATEGORIES,
    type ConformanceCategory,
    type ConformanceConfig,
    type ConformanceReport,
    type ConformanceScenario,
    type ExpectedCall,
    type JsonObject,
    type ScenarioResult,
} from "../src/conformance/types.ts";
import { concreteArgs, partialOverride, startMockModel } from "./conformance/fixtures.ts";

const MAIN = fileURLToPath(new URL("../src/conformance/main.ts", import.meta.url));
const BIN = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));
const EXPECTED_CATEGORY_COUNTS: Record<ConformanceCategory, number> = {
    single: 6,
    parallel: 5,
    nested: 7,
    strings: 6,
    unicode: 5,
    thinking: 5,
    recovery: 6,
};
const TOTAL_CALLS = 53;

function configFor(baseUrl: string, overrides: Partial<ConformanceConfig> = {}): ConformanceConfig {
    return {
        baseUrl,
        model: "test-model",
        timeoutMs: 5000,
        concurrency: 4,
        retries: 0,
        stream: false,
        thinking: false,
        ...overrides,
    };
}

function assertFullPass(report: ConformanceReport, stream: boolean, model = "test-model"): void {
    assert.equal(report.schemaVersion, 1);
    assert.equal(report.model, model);
    assert.equal(report.stream, stream);
    assert.equal(report.summary.scenarios, 40);
    assert.equal(report.summary.passed, 40);
    assert.equal(report.summary.failed, 0);
    assert.equal(report.summary.passPercent, 100);
    assert.equal(report.summary.calls, TOTAL_CALLS);
    assert.equal(report.summary.validCalls, TOTAL_CALLS);
    assert.equal(report.summary.malformedCalls, 0);
    assert.deepEqual(Object.keys(report.categories), [...CONFORMANCE_CATEGORIES]);
    assert.equal(report.scenarios.length, 40);

    for (const scenario of report.scenarios) {
        assert.equal(scenario.status, "pass", `${scenario.id}: ${scenario.failures.join("; ")}`);
        assert.deepEqual(scenario.failures, []);
        assert.equal(scenario.calls, scenario.validCalls);
        assert.equal(scenario.malformedCalls, 0);
        assert.ok(scenario.validCalls >= 1);
    }

    for (const category of CONFORMANCE_CATEGORIES) {
        const entry = report.categories[category];

        assert.equal(entry.scenarios, EXPECTED_CATEGORY_COUNTS[category]);
        assert.equal(entry.passed, entry.scenarios);
        assert.equal(entry.failed, 0);
        assert.equal(entry.passPercent, 100);
        assert.equal(entry.calls, entry.validCalls);
        assert.equal(entry.malformedCalls, 0);
    }

    assert.ok(Number.isFinite(Date.parse(report.startedAt)));
    assert.ok(report.durationMs >= 0);
}

// ─── Scenario catalog ──────────────────────────────────────────────────

test("the suite has 40 scenarios across the plan's seven categories with valid expectations", () => {
    assert.equal(SCENARIOS.length, 40);

    const ids = new Set<string>();
    const prompts = new Set<string>();
    const counts = Object.fromEntries(
        CONFORMANCE_CATEGORIES.map((category) => [category, 0]),
    ) as Record<ConformanceCategory, number>;
    const usedTools = new Set<string>();

    for (const scenario of SCENARIOS) {
        assert.ok(!ids.has(scenario.id), `duplicate id ${scenario.id}`);
        ids.add(scenario.id);
        counts[scenario.category]++;

        const user = scenario.messages.find((message) => message.role === "user");
        const prompt = user?.content;

        assert.ok(typeof prompt === "string" && prompt.length > 0);
        assert.ok(!prompts.has(prompt), `duplicate prompt for ${scenario.id}`);
        prompts.add(prompt);

        const names = scenario.tools.map((tool) => tool.name);

        assert.equal(names.length, new Set(names).size, `${scenario.id} repeats a tool`);
        assert.ok(scenario.tools.length >= 1);
        assert.ok(scenario.turns.length >= 1);

        for (const tool of scenario.tools) {
            assert.equal(tool.name in TOOLS, true, `${scenario.id}: unknown tool ${tool.name}`);
            assert.equal(tool.parameters.type, "object");
            assert.equal(tool.parameters.additionalProperties, false);
            assert.ok(tool.description.length > 0);
        }

        for (const [turnIndex, turn] of scenario.turns.entries()) {
            assert.ok(turn.expected.length >= 1, `${scenario.id} turn ${turnIndex + 1}`);

            if (turnIndex < scenario.turns.length - 1) {
                assert.ok((turn.toolError ?? "").length > 0, `${scenario.id} needs toolError`);
            }

            for (const expected of turn.expected) {
                assert.ok(
                    names.includes(expected.name),
                    `${scenario.id}: ${expected.name} not offered`,
                );
                usedTools.add(expected.name);
                assert.ok(
                    Object.values(expected.args ?? {}).every(
                        (matcher) => matcher.match === "exact" || matcher.match === "collapsed",
                    ),
                    `${scenario.id}: fixtures need concrete matchers`,
                );
                const tool = scenario.tools.find((entry) => entry.name === expected.name)!;
                const errors = validateSchema(tool.parameters, concreteArgs(expected));

                assert.deepEqual(errors, [], `${scenario.id}: expected args violate schema`);
            }
        }
    }

    assert.deepEqual(counts, EXPECTED_CATEGORY_COUNTS);
    assert.equal(usedTools.size, Object.keys(TOOLS).length);
    assert.equal(
        SCENARIOS.filter((scenario) => scenario.category === "recovery").every(
            (scenario) => scenario.turns.length === 2,
        ),
        true,
    );
});

// ─── Schema validation and matchers ────────────────────────────────────

test("JSON values compare structurally and matchers compare only what they are meant to", () => {
    assert.equal(deepEqual({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }), true);
    assert.equal(deepEqual([1, 2], [2, 1]), false);
    assert.equal(deepEqual({ a: 1 }, { a: 1, b: 2 }), false);
    assert.equal(deepEqual(1, "1"), false);

    assert.equal(matchArg(exact({ path: "a", n: 2 }), { n: 2, path: "a" }), true);
    assert.equal(matchArg(exact("a"), "b"), false);
    assert.equal(matchArg(collapsed("  Hello\n   world "), "Hello world"), true);
    assert.equal(matchArg(collapsed("hello"), "HELLO"), false);
    assert.equal(matchArg(collapsed("hello"), 42), false);
    assert.equal(matchArg(contains("lo wo"), "hello world"), true);
    assert.equal(matchArg(contains("x"), "hello"), false);
    assert.equal(matchArg(pattern("^ab+$"), "abbb"), true);
    assert.equal(matchArg(pattern("^ab+$"), "ac"), false);
    assert.equal(normalizeWhitespace(" a \t b\n c "), "a b c");
    assert.equal(describeMatcher(exact("x")), '"x"');
    assert.equal(describeMatcher(collapsed("x")), 'text "x"');
    assert.equal(describeMatcher(contains("x")), 'text containing "x"');
    assert.equal(describeMatcher(pattern("^x", "i")), "text matching /^x/i");
    const cut = brief("a".repeat(120), 10);

    assert.equal(cut.length, 10);
    assert.ok(cut.endsWith("…"));
    assert.equal(brief(undefined), "undefined");
});

test("the JSON Schema subset validates types, nested shapes, bounds and additional properties", () => {
    const schema: JsonObject = {
        type: "object",
        required: ["path", "mode"],
        additionalProperties: false,
        properties: {
            path: { type: "string", minLength: 2, maxLength: 5, pattern: "^[a-z]+$" },
            mode: { type: "string", enum: ["read", "write"] },
            count: { type: "integer", minimum: 1, maximum: 3 },
            ratio: { type: "number", exclusiveMinimum: 0, exclusiveMaximum: 1 },
            flag: { type: "boolean", const: true },
            items: { type: "array", minItems: 1, maxItems: 2, items: { type: "string" } },
            nested: {
                type: "object",
                minProperties: 1,
                maxProperties: 2,
                properties: { any: { type: ["string", "number"] } },
            },
        },
    };

    assert.deepEqual(validateSchema(schema, { path: "abc", mode: "read" }), []);
    assert.deepEqual(
        validateSchema(schema, {
            path: "abc",
            mode: "write",
            count: 2,
            ratio: 0.5,
            flag: true,
            items: ["a", "b"],
            nested: { any: 1 },
        }),
        [],
    );
    assert.deepEqual(validateSchema(true, { anything: 1 }), []);
    assert.match(validateSchema(false, 1)[0] ?? "", /no value is allowed/);

    const missing = validateSchema(schema, { path: "abc" });

    assert.ok(missing.some((error) => error.includes("$.mode: required field is missing")));
    assert.ok(
        validateSchema(schema, { path: 1, mode: "read" })[0]?.includes(
            "$.path: expected string, got integer",
        ),
    );
    assert.ok(validateSchema(schema, { path: "a", mode: "read" })[0]?.includes("at least 2"));
    assert.ok(validateSchema(schema, { path: "abcdef", mode: "read" })[0]?.includes("at most 5"));
    assert.ok(validateSchema(schema, { path: "A1", mode: "read" })[0]?.includes("must match"));
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "other" })[0]?.includes("must be one of"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", count: 0 })[0]?.includes("at least 1"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", count: 4 })[0]?.includes("at most 3"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", count: 1.5 })[0]?.includes(
            "expected integer",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", ratio: 0 })[0]?.includes(
            "greater than 0",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", ratio: 1 })[0]?.includes("less than 1"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", flag: false })[0]?.includes(
            "must equal true",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", items: [] })[0]?.includes("at least 1"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", items: ["a", "b", "c"] })[0]?.includes(
            "at most 2",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", items: [1] })[0]?.includes(
            "$.items[0]: expected string",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", nested: {} })[0]?.includes(
            "at least 1",
        ),
    );
    assert.ok(
        validateSchema(schema, {
            path: "abc",
            mode: "read",
            nested: { a: 1, b: 2, c: 3 },
        })[0]?.includes("at most 2"),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", nested: { any: true } })[0]?.includes(
            "expected string or number, got boolean",
        ),
    );
    assert.ok(
        validateSchema(schema, { path: "abc", mode: "read", extra: 1 })[0]?.includes("not allowed"),
    );
    assert.ok(validateSchema({ type: "object", properties: {} }, null)[0]?.includes("got null"));
    assert.ok(validateSchema({ type: "object" }, [])[0]?.includes("got array"));
    assert.ok(validateSchema({ type: "string", minLength: 2 }, "é")[0]?.includes("at least 2"));
    assert.equal(validateSchema({ type: "string", minLength: 1 }, "🚀")[0], undefined);
    // String length counts Unicode code points; the emoji is one character.
    assert.deepEqual(validateSchema({ type: "string", minLength: 1, maxLength: 1 }, "🚀"), []);
});

// ─── Request construction, response parsing and argument decoding ──────

test("the request body uses normal chat completions function tools and optional switches", () => {
    const tool = TOOLS.read_file;
    const messages = [{ role: "user" as const, content: "hi" }];
    const plain = buildChatRequest({
        model: "m",
        messages,
        tools: [tool],
        stream: false,
        thinking: false,
    });

    assert.equal(plain.model, "m");
    assert.deepEqual(plain.messages, messages);
    assert.equal(plain.tool_choice, "auto");
    assert.equal(plain.stream, false);
    assert.equal("stream_options" in plain, false);
    assert.equal("max_tokens" in plain, false);
    assert.equal("chat_template_kwargs" in plain, false);
    assert.deepEqual(plain.tools, [
        {
            type: "function",
            function: {
                name: "read_file",
                description: tool.description,
                parameters: tool.parameters,
            },
        },
    ]);

    const full = buildChatRequest({
        model: "m",
        messages,
        tools: [tool],
        stream: true,
        thinking: true,
        maxTokens: 512,
    });

    assert.equal(full.stream, true);
    assert.deepEqual(full.stream_options, { include_usage: true });
    assert.equal(full.max_tokens, 512);
    assert.deepEqual(full.chat_template_kwargs, {
        enable_thinking: true,
        reasoning_effort: "medium",
    });
    assert.equal(normalizeBaseUrl(" http://127.0.0.1:9090/v1/// "), "http://127.0.0.1:9090/v1");
    assert.equal(
        completionsUrl("http://127.0.0.1:9090/v1/"),
        "http://127.0.0.1:9090/v1/chat/completions",
    );
    assert.throws(() => normalizeBaseUrl("ftp://host/v1"), /http:\/\/ or https:\/\//);
    assert.throws(() => normalizeBaseUrl("not a url"), /full address/);
    assert.throws(() => normalizeBaseUrl("http://user:pass@host/v1"), /Put the API key/);
    assert.throws(() => normalizeBaseUrl("http://host/v1?key=1"), /query string/);
});

test("non-streaming responses parse tool calls, reasoning, refusals and protocol errors", () => {
    const ok = parseChatResponse(
        JSON.stringify({
            choices: [
                {
                    message: {
                        role: "assistant",
                        content: "Working.",
                        reasoning_content: "Think first.",
                        tool_calls: [
                            {
                                id: "call_1",
                                type: "function",
                                function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                            },
                        ],
                    },
                    finish_reason: "tool_calls",
                },
            ],
        }),
        "application/json",
        false,
    );

    assert.deepEqual(ok, {
        toolCalls: [{ id: "call_1", name: "read_file", argumentsText: '{"path":"a.txt"}' }],
        content: "Working.",
        thinking: "Think first.",
        finishReason: "tool_calls",
    });

    const refusal = parseChatResponse(
        JSON.stringify({
            choices: [
                {
                    message: {
                        role: "assistant",
                        content: [{ type: "text", text: "No." }],
                        refusal: "Not allowed",
                    },
                },
            ],
        }),
        "application/json",
        false,
    );

    assert.equal(refusal.refusal, "Not allowed");
    assert.equal(refusal.content, "No.");
    assert.deepEqual(refusal.toolCalls, []);

    const malformedCall = parseChatResponse(
        JSON.stringify({
            choices: [
                {
                    message: {
                        tool_calls: [
                            { id: "x", function: { name: "read_file" } },
                            "bad-entry",
                            { function: { name: 42, arguments: {} } },
                            { id: "y", function: { name: "list_files", arguments: "{}" } },
                        ],
                    },
                },
            ],
        }),
        undefined,
        false,
    );

    assert.deepEqual(malformedCall.toolCalls, [
        { id: "x", name: "read_file" },
        { name: "" },
        { name: "" },
        { id: "y", name: "list_files", argumentsText: "{}" },
    ]);

    assert.throws(() => parseChatResponse("", undefined, false), /empty response/);
    assert.throws(() => parseChatResponse("not json", undefined, false), /neither JSON nor an SSE/);
    assert.throws(() => parseChatResponse("{bad", undefined, false), /invalid JSON/);
    assert.throws(() => parseChatResponse("[]", undefined, false), /not an object/);
    assert.throws(
        () =>
            parseChatResponse(
                JSON.stringify({ error: { message: "bad things" } }),
                undefined,
                false,
            ),
        /endpoint error: bad things/,
    );
    assert.throws(
        () => parseChatResponse(JSON.stringify({ choices: [] }), undefined, false),
        /no choices/,
    );
    assert.throws(
        () => parseChatResponse(JSON.stringify({ choices: [{}] }), undefined, false),
        /has no message/,
    );
    assert.throws(
        () =>
            parseChatResponse(
                JSON.stringify({ choices: [{ message: { tool_calls: "nope" } }] }),
                undefined,
                false,
            ),
        /tool_calls is not an array/,
    );
    assert.throws(
        () => parseChatResponse(JSON.stringify({ choices: [null] }), undefined, false),
        /choice is not an object/,
    );
});

test("streaming SSE responses parse fragmented parallel calls, reasoning and errors", () => {
    const frames = [
        ": keep-alive",
        "",
        'event: message\ndata: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_content":"Think "}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"reasoning_content":"hard."}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"content":"Calling "}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"id":"call_b","type":"function","function":{"name":"list","arguments":"{\\"p"}}]}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read","arguments":"{\\"x\\":"}}]}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":1,"function":{"arguments":"ath\\":\\"b\\"}"}}]}}]}',
        "",
        'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"1}"}}]}}]}',
        "",
        'data: {"choices":[],"usage":{"prompt_tokens":1}}',
        "",
        'data: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}',
        "",
        "data: [DONE]",
        "",
    ].join("\n");
    const reply = parseChatResponse(frames, "text/event-stream", true);

    assert.equal(reply.thinking, "Think hard.");
    assert.equal(reply.content, "Calling ");
    assert.equal(reply.finishReason, "tool_calls");
    assert.deepEqual(reply.toolCalls, [
        { id: "call_a", name: "read", argumentsText: '{"x":1}' },
        { id: "call_b", name: "list", argumentsText: '{"path":"b"}' },
    ]);

    // A stream request answered with plain JSON still works.
    const jsonOnStream = parseChatResponse(
        JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
        "application/json",
        true,
    );

    assert.equal(jsonOnStream.content, "ok");
    // A non-stream request answered with SSE also works.
    const streamOnPlain = parseChatResponse(
        'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: [DONE]\n\n',
        undefined,
        false,
    );

    assert.equal(streamOnPlain.content, "hi");
    assert.throws(
        () =>
            parseChatResponse('data: {"error":{"message":"boom"}}\n\n', "text/event-stream", true),
        /endpoint error: boom/,
    );
    assert.throws(
        () => parseChatResponse("data: not-json\n\n", "text/event-stream", true),
        /invalid JSON in SSE/,
    );
    assert.throws(
        () => parseChatResponse("data: 42\n\n", "text/event-stream", true),
        /not a JSON object/,
    );
    assert.throws(
        () => parseChatResponse('data: {"choices":[null]}\n\n', "text/event-stream", true),
        /SSE choice is not an object/,
    );
    assert.throws(
        () => parseChatResponse("data: [DONE]\n\n", "text/event-stream", true),
        /no choices/,
    );
    const nonstreamShapedStream = parseChatResponse(
        'data: {"choices":[{"message":{"content":"from message"}}]}\n\ndata: [DONE]\n\n',
        "text/event-stream",
        true,
    );

    assert.equal(nonstreamShapedStream.content, "from message");
    const refusalStream = parseChatResponse(
        'data: {"choices":[{"delta":{"refusal":"I cannot"}}]}\n\n',
        undefined,
        true,
    );

    assert.equal(refusalStream.refusal, "I cannot");
    const badToolEntry = parseChatResponse(
        'data: {"choices":[{"delta":{"tool_calls":["nope",{"index":0,"function":{"name":"read","arguments":42}}]}}]}\n\n',
        undefined,
        true,
    );

    assert.equal(badToolEntry.toolCalls.length, 2);
    assert.equal(badToolEntry.toolCalls[0]?.name, "");
    assert.equal(badToolEntry.toolCalls[1]?.argumentsText, undefined);
});

test("tool arguments must decode to one JSON object and malformed values are classified", () => {
    assert.deepEqual(parseToolArguments('{"path":"a.txt"}'), { args: { path: "a.txt" } });
    assert.match(parseToolArguments(undefined).error ?? "", /missing/);
    assert.match(parseToolArguments("  ").error ?? "", /empty/);
    assert.match(parseToolArguments("{bad").error ?? "", /invalid JSON/);
    assert.match(parseToolArguments("[]").error ?? "", /got an array/);
    assert.match(parseToolArguments("null").error ?? "", /got null/);
    assert.match(parseToolArguments("42").error ?? "", /got number/);
    assert.equal(errorMessage(new Error("outer", { cause: new Error("inner") })), "outer (inner)");
    assert.equal(errorMessage("plain"), "plain");
    assert.equal(cleanText("hi\n there", undefined, 4), "hi t");
    assert.equal(cleanText("key=supersecret", "supersecret"), "key=[redacted]");
});

// ─── Full fixture: 100% in both transports and request-shape checks ─────

test("the generated fixture passes all 40 scenarios without streaming", async () => {
    const mock = await startMockModel();

    try {
        const report = await runConformance(configFor(mock.baseUrl));

        assertFullPass(report, false);
        assert.equal(report.summary.minScore, null);
        assert.equal(report.summary.meetsThreshold, null);
        const human = formatReport(report);

        assert.match(human, /Failures: none/);
        assert.match(human, /Threshold: none/);
        assert.equal(mock.requests.length, 46);
        assert.equal(new Set(mock.requests.map((record) => record.headers.authorization)).size, 1);
        assert.equal(mock.requests[0]?.headers.authorization, undefined);

        const prompts = new Set<string>();

        for (const record of mock.requests) {
            assert.equal(record.body.model, "test-model");
            assert.equal(record.body.tool_choice, "auto");
            assert.equal(record.body.stream, false);
            assert.equal("stream_options" in record.body, false);
            assert.equal("max_tokens" in record.body, false);
            assert.equal("chat_template_kwargs" in record.body, false);
            const tools = record.body.tools as {
                type: string;
                function: { name: string; parameters: JsonObject };
            }[];

            assert.ok(Array.isArray(tools) && tools.length >= 1);
            assert.equal(
                tools.every(
                    (tool) =>
                        tool.type === "function" && tool.function.parameters.type === "object",
                ),
                true,
            );
            const messages = record.body.messages as {
                role: string;
                content?: string;
                tool_calls?: unknown[];
                tool_call_id?: string;
            }[];

            assert.ok(Array.isArray(messages));
            const user = messages.find((message) => message.role === "user");

            assert.ok(user !== undefined && typeof user.content === "string");
            prompts.add(user.content);
        }

        assert.equal(prompts.size, 40);
        const withSystem = mock.requests.find((record) =>
            (record.body.messages as { role: string }[]).some(
                (message) => message.role === "system",
            ),
        );

        assert.ok(withSystem, "thinking scenario sends a system message");

        const secondRecovery = mock.requests.find((record) => {
            const messages = record.body.messages as { role: string; content?: string }[];

            return (
                messages.some(
                    (message) =>
                        message.role === "user" && message.content?.includes("limts.ts") === true,
                ) && messages.some((message) => message.role === "tool")
            );
        });

        assert.ok(secondRecovery, "a recovery scenario sends a second turn with a tool result");
        const messages = secondRecovery.body.messages as {
            role: string;
            tool_call_id?: string;
            content?: string;
            tool_calls?: {
                id: string;
                type: string;
                function: { name: string; arguments: string };
            }[];
        }[];
        const assistant = messages.find((message) => message.role === "assistant");
        const toolMessage = messages.find((message) => message.role === "tool");

        assert.ok(assistant?.tool_calls?.[0]);
        assert.equal(assistant.tool_calls[0].type, "function");
        assert.equal(assistant.tool_calls[0].function.name, "read_file");
        assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), {
            path: "src/server/limts.ts",
            start_line: 1,
            end_line: 40,
        });
        assert.equal(toolMessage?.tool_call_id, assistant.tool_calls[0].id);
        assert.match(toolMessage?.content ?? "", /ENOENT/);
    } finally {
        await mock.close();
    }
});

test("the generated fixture passes all 40 scenarios over streaming with auth, thinking and max_tokens", async () => {
    const mock = await startMockModel();
    const secret = "test-bearer-token-9f3a";
    const config = configFor(mock.baseUrl, {
        stream: true,
        thinking: true,
        maxTokens: 1024,
        apiKey: secret,
    });

    try {
        const report = await runConformance(config);

        assertFullPass(report, true);
        assert.equal(report.summary.minScore, null);
        assert.equal(report.summary.meetsThreshold, null);
        assert.equal(report.thinking, true);
        assert.equal(report.maxTokens, 1024);
        assert.equal(report.timeoutMs, 5000);
        assert.equal(report.concurrency, 4);
        assert.equal(report.retries, 0);
        assert.equal(JSON.stringify(report).includes(secret), false);
        assert.equal(mock.requests.length, 46);

        for (const record of mock.requests) {
            assert.equal(record.headers.authorization, `Bearer ${secret}`);
            assert.equal(record.body.stream, true);
            assert.deepEqual(record.body.stream_options, { include_usage: true });
            assert.equal(record.body.max_tokens, 1024);
            assert.deepEqual(record.body.chat_template_kwargs, {
                enable_thinking: true,
                reasoning_effort: "medium",
            });
        }
    } finally {
        await mock.close();
    }
});

// ─── Partial fixture: scoring, malformed count and categories ──────────

test("the partial fixture scores 35/40 with one malformed call and clear per-category failures", async () => {
    const mock = await startMockModel({ override: partialOverride });

    try {
        const report = await runConformance(configFor(mock.baseUrl, { minScore: 90 }));

        assert.equal(report.summary.scenarios, 40);
        assert.equal(report.summary.passed, 35);
        assert.equal(report.summary.failed, 5);
        assert.equal(report.summary.passPercent, 87.5);
        assert.equal(report.summary.calls, 51);
        assert.equal(report.summary.validCalls, 49);
        assert.equal(report.summary.malformedCalls, 1);
        assert.equal(report.summary.minScore, 90);
        assert.equal(report.summary.meetsThreshold, false);
        assert.equal(mock.requests.length, 46);

        const byId = new Map(report.scenarios.map((scenario) => [scenario.id, scenario]));

        const failed = (id: string): ScenarioResult => {
            const scenario = byId.get(id);

            assert.ok(scenario, id);
            assert.equal(scenario.status, "fail", id);

            return scenario;
        };

        const wrongArgs = failed("single-read-line-range");

        assert.equal(wrongArgs.calls, 1);
        assert.equal(wrongArgs.validCalls, 1);
        assert.equal(wrongArgs.malformedCalls, 0);
        assert.match(wrongArgs.failures.join(" "), /arguments\.end_line: expected 25, got 24/);

        const malformed = failed("nested-http-headers-body");

        assert.equal(malformed.calls, 1);
        assert.equal(malformed.validCalls, 0);
        assert.equal(malformed.malformedCalls, 1);
        assert.match(malformed.failures.join(" "), /malformed tool arguments: invalid JSON/);

        const dropped = failed("parallel-read-two-files");

        assert.equal(dropped.calls, 1);
        assert.equal(dropped.validCalls, 1);
        assert.match(dropped.failures.join(" "), /expected 2 tool call\(s\), got 1/);

        const unknown = failed("unicode-read-path");

        assert.equal(unknown.calls, 1);
        assert.equal(unknown.validCalls, 0);
        assert.equal(unknown.malformedCalls, 0);
        assert.match(unknown.failures.join(" "), /unknown tool "read_files"/);

        const recovery = failed("recovery-timeout-retry");

        assert.equal(recovery.calls, 1);
        assert.equal(recovery.validCalls, 1);
        assert.match(recovery.failures.join(" "), /turn 2: no tool call in response/);

        assert.equal(report.categories.single.passed, 5);
        assert.equal(report.categories.single.failed, 1);
        assert.equal(report.categories.single.passPercent, 83.33);
        assert.equal(report.categories.parallel.passed, 4);
        assert.equal(report.categories.parallel.passPercent, 80);
        assert.equal(report.categories.nested.passed, 6);
        assert.equal(report.categories.nested.passPercent, 85.71);
        assert.equal(report.categories.strings.passed, 6);
        assert.equal(report.categories.unicode.passed, 4);
        assert.equal(report.categories.thinking.passed, 5);
        assert.equal(report.categories.recovery.passed, 5);
        assert.equal(report.categories.recovery.passPercent, 83.33);

        const human = formatReport(report);

        assert.match(human, /test-model @ http:\/\/127\.0\.0\.1:\d+\/v1 \(non-streaming\)/);
        assert.match(human, /35\/40 passed \(87\.5%\)/);
        assert.match(human, /51 \(49 valid, 1 malformed\)/);
        assert.match(human, /single\s+5\/6/);
        assert.match(human, /nested-http-headers-body \[nested\]:/);
        assert.match(human, /87\.5% vs 90% -> FAIL/);
    } finally {
        await mock.close();
    }
});

test("concurrency runs scenarios in parallel without exceeding its limit and preserves report order", async () => {
    const mock = await startMockModel({ delayMs: 30 });
    const subset = SCENARIOS.slice(0, 6);

    try {
        const report = await runConformance(configFor(mock.baseUrl, { concurrency: 3 }), subset);

        assert.equal(mock.maxActive(), 3);
        assert.ok(mock.requests.length === 6);
        assert.deepEqual(
            report.scenarios.map((scenario) => scenario.id),
            subset.map((scenario) => scenario.id),
        );
        assert.equal(report.summary.passed, 6);
        assert.equal(report.concurrency, 3);
    } finally {
        await mock.close();
    }
});

// ─── Focused failure modes and HTTP handling ───────────────────────────

const TINY_EXPECTED: ExpectedCall = { name: "read_file", args: { path: exact("a.txt") } };

function tinyScenario(id: string): ConformanceScenario {
    return {
        id,
        category: "single",
        messages: [{ role: "user", content: `Perform ${id}.` }],
        tools: toolsFor("read_file"),
        turns: [{ expected: [TINY_EXPECTED] }],
    };
}

function successfulReadReply(): string {
    return JSON.stringify({
        choices: [
            {
                message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                        {
                            id: "call_ok",
                            type: "function",
                            function: { name: "read_file", arguments: '{"path":"a.txt"}' },
                        },
                    ],
                },
                finish_reason: "tool_calls",
            },
        ],
    });
}

function sendJsonResponse(response: ServerResponse, status: number, body: unknown): void {
    const text = typeof body === "string" ? body : JSON.stringify(body);

    response.writeHead(status, { "content-type": "application/json" });
    response.end(text);
}

async function withServer(
    handler: (
        request: IncomingMessage,
        body: string,
        response: ServerResponse,
    ) => void | Promise<void>,
    run: (baseUrl: string, seen: { headers: IncomingHttpHeaders; body: string }[]) => Promise<void>,
): Promise<void> {
    const seen: { headers: IncomingHttpHeaders; body: string }[] = [];
    const server = createServer((request, response) => {
        void (async () => {
            const chunks: Buffer[] = [];

            for await (const chunk of request as AsyncIterable<Buffer>) {
                chunks.push(chunk);
            }

            const body = Buffer.concat(chunks).toString("utf8");

            seen.push({ headers: { ...request.headers }, body });

            try {
                await handler(request, body, response);
            } catch {
                if (!response.headersSent) {
                    sendJsonResponse(response, 500, { error: { message: "test server failure" } });
                } else if (!response.writableEnded) {
                    response.end();
                }
            }
        })();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;

    try {
        await run(`http://127.0.0.1:${String(port)}/v1`, seen);
    } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

test("mock response overrides cover schema violations, wrong names, refusals and extra calls", async () => {
    const scenario = tinyScenario("tiny-overrides");

    // Schema violation: JSON parses and the name is known, but path is not a string.
    {
        const mock = await startMockModel({
            scenarios: [scenario],
            override: () => ({
                calls: [{ name: "read_file", arguments: { path: 42 } }],
            }),
        });

        try {
            const result = await runScenario(scenario, configFor(mock.baseUrl, { concurrency: 1 }));

            assert.equal(result.status, "fail");
            assert.equal(result.calls, 1);
            assert.equal(result.validCalls, 0);
            assert.equal(result.malformedCalls, 0);
            assert.match(result.failures.join(" "), /schema violation: \$\.path: expected string/);
        } finally {
            await mock.close();
        }
    }

    // No call: finish_reason=stop with content.
    {
        const mock = await startMockModel({
            scenarios: [scenario],
            override: () => ({ calls: [], content: "Here is the answer instead." }),
        });

        try {
            const result = await runScenario(scenario, configFor(mock.baseUrl));

            assert.equal(result.status, "fail");
            assert.equal(result.calls, 0);
            assert.match(
                result.failures.join(" "),
                /no tool call in response \(finish_reason=stop/,
            );
            assert.match(result.failures.join(" "), /Here is the answer instead/);
        } finally {
            await mock.close();
        }
    }

    // Refusal.
    {
        const mock = await startMockModel({
            scenarios: [scenario],
            override: () => ({ calls: [], refusal: "I will not call that tool." }),
        });

        try {
            const result = await runScenario(scenario, configFor(mock.baseUrl));

            assert.equal(result.status, "fail");
            assert.match(result.failures.join(" "), /model refused: I will not call that tool/);
        } finally {
            await mock.close();
        }
    }

    // Two calls when one is expected: both valid, but the count fails.
    {
        const mock = await startMockModel({
            scenarios: [scenario],
            override: () => ({
                calls: [
                    { name: "read_file", arguments: { path: "a.txt" } },
                    { name: "read_file", arguments: { path: "b.txt" } },
                ],
            }),
        });

        try {
            const result = await runScenario(scenario, configFor(mock.baseUrl));

            assert.equal(result.status, "fail");
            assert.equal(result.calls, 2);
            assert.equal(result.validCalls, 2);
            assert.match(result.failures.join(" "), /expected 1 tool call\(s\), got 2/);
        } finally {
            await mock.close();
        }
    }
});

test("missing arguments, no choices, invalid JSON and refusals fail cleanly without hangs", async () => {
    const scenario = tinyScenario("tiny-http-protocol");
    const config = configFor("http://127.0.0.1:1/v1", { retries: 0, timeoutMs: 2000 });

    await withServer(
        (request, _body, response) => {
            if (request.url === "/v1/chat/completions") {
                sendJsonResponse(response, 200, {
                    choices: [
                        {
                            message: {
                                role: "assistant",
                                tool_calls: [
                                    { id: "x", type: "function", function: { name: "read_file" } },
                                ],
                            },
                        },
                    ],
                });
            }
        },
        async (baseUrl) => {
            const missing = await runScenario(scenario, { ...config, baseUrl });

            assert.equal(missing.status, "fail");
            assert.equal(missing.calls, 1);
            assert.equal(missing.validCalls, 0);
            assert.equal(missing.malformedCalls, 1);
            assert.match(missing.failures.join(" "), /arguments are missing/);
        },
    );

    for (const [body, pattern] of [
        ["{}", /response has no choices/],
        ["{not json", /invalid JSON/],
        ["", /empty response/],
        [
            JSON.stringify({
                choices: [{ message: { role: "assistant", content: "No call." } }],
            }),
            /no tool call in response/,
        ],
    ] as const) {
        await withServer(
            (_request, _body, response) => {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(body);
            },
            async (baseUrl) => {
                const result = await runScenario(scenario, { ...config, baseUrl });

                assert.equal(result.status, "fail");
                assert.match(result.failures.join(" "), pattern);
            },
        );
    }

    // A token-limit stop is named as such.
    await withServer(
        (_request, _body, response) => {
            sendJsonResponse(response, 200, {
                choices: [
                    {
                        message: { role: "assistant", content: "Partial" },
                        finish_reason: "length",
                    },
                ],
            });
        },
        async (baseUrl) => {
            const result = await runScenario(scenario, { ...config, baseUrl });

            assert.match(result.failures.join(" "), /finish_reason=length/);
        },
    );
});

test("HTTP 500 errors redact the API key and bounded retries recover from a transient 503", async () => {
    const scenario = tinyScenario("tiny-http-errors");
    const secret = "secret-conformance-key-8842";

    await withServer(
        (_request, _body, response) => {
            sendJsonResponse(response, 500, {
                error: { message: `upstream rejected ${secret} while busy` },
            });
        },
        async (baseUrl, seen) => {
            const result = await runScenario(scenario, {
                ...configFor(baseUrl, { retries: 0, timeoutMs: 1000, apiKey: secret }),
            });

            assert.equal(result.status, "fail");
            assert.equal(result.calls, 0);
            assert.equal(seen.length, 1);
            assert.equal(seen[0]?.headers.authorization, `Bearer ${secret}`);
            const text = result.failures.join(" ");

            assert.match(text, /turn 1: HTTP 500: upstream rejected \[redacted\] while busy/);
            assert.equal(text.includes(secret), false);
        },
    );

    let count = 0;

    await withServer(
        (_request, body, response) => {
            count++;
            const parsed = JSON.parse(body) as { messages: unknown[] };

            assert.ok(Array.isArray(parsed.messages));

            if (count === 1) {
                sendJsonResponse(response, 503, { error: { message: "loading" } });
            } else {
                response.writeHead(200, { "content-type": "application/json" });
                response.end(successfulReadReply());
            }
        },
        async (baseUrl) => {
            const result = await runScenario(scenario, {
                ...configFor(baseUrl, { retries: 1, timeoutMs: 1000 }),
            });

            assert.equal(result.status, "pass", result.failures.join("; "));
            assert.equal(result.calls, 1);
            assert.equal(result.validCalls, 1);
            assert.equal(count, 2);
        },
    );

    await withServer(
        (_request, _body, response) => {
            sendJsonResponse(response, 429, { error: { message: "slow down" } });
        },
        async (baseUrl, seen) => {
            const result = await runScenario(scenario, {
                ...configFor(baseUrl, { retries: 1, timeoutMs: 1000 }),
            });

            assert.equal(result.status, "fail");
            assert.equal(seen.length, 2);
            assert.match(result.failures.join(" "), /HTTP 429: slow down \(after 2 attempts\)/);
        },
    );
});

test("timeouts end each attempt at the configured limit and retry only as bounded", async () => {
    const scenario = tinyScenario("tiny-timeout");

    await withServer(
        () => {
            // Never answer: the runner must time out on its own.
        },
        async (baseUrl, seen) => {
            const started = performance.now();
            const result = await runScenario(scenario, {
                ...configFor(baseUrl, { retries: 0, timeoutMs: 40 }),
            });
            const elapsed = performance.now() - started;

            assert.equal(result.status, "fail");
            assert.equal(seen.length, 1);
            assert.match(result.failures.join(" "), /request timed out after 40 ms/);
            assert.ok(elapsed < 1500, `timeout took ${String(elapsed)} ms`);
        },
    );

    await withServer(
        () => {
            // Also never answers, to prove the retry count is bounded.
        },
        async (baseUrl, seen) => {
            const result = await runScenario(scenario, {
                ...configFor(baseUrl, { retries: 1, timeoutMs: 30 }),
            });

            assert.equal(result.status, "fail");
            assert.equal(seen.length, 2);
            assert.match(result.failures.join(" "), /timed out after 30 ms/);
            assert.match(result.failures.join(" "), /after 2 attempts/);
        },
    );
});

// ─── CLI parsing, environment keys, JSON output and exit codes ─────────

test("CLI flags parse, reject unknown or unsafe options, and validate ranges", () => {
    const defaults = parseCliArgs([]);

    assert.equal(defaults.help, false);
    assert.equal(defaults.apiKeyEnv, "CONFORMANCE_API_KEY");
    assert.equal(defaults.explicitApiKeyEnv, false);
    assert.equal(defaults.timeoutMs, 120_000);
    assert.equal(defaults.concurrency, 1);
    assert.equal(defaults.retries, 1);
    assert.equal(defaults.stream, false);
    assert.equal(defaults.thinking, false);
    assert.equal(defaults.json, false);

    const parsed = parseCliArgs([
        "--base-url",
        "http://127.0.0.1:9090/v1/",
        "--model",
        "agent",
        "--api-key-env",
        "MY_TOKEN",
        "--timeout-ms",
        "2500",
        "--concurrency",
        "3",
        "--retries",
        "0",
        "--min-score",
        "87.5",
        "--max-tokens",
        "512",
        "--stream",
        "--thinking",
        "--json",
    ]);

    assert.equal(parsed.baseUrl, "http://127.0.0.1:9090/v1/");
    assert.equal(parsed.model, "agent");
    assert.equal(parsed.apiKeyEnv, "MY_TOKEN");
    assert.equal(parsed.explicitApiKeyEnv, true);
    assert.equal(parsed.timeoutMs, 2500);
    assert.equal(parsed.concurrency, 3);
    assert.equal(parsed.retries, 0);
    assert.equal(parsed.minScore, 87.5);
    assert.equal(parsed.maxTokens, 512);
    assert.equal(parsed.stream, true);
    assert.equal(parsed.thinking, true);
    assert.equal(parsed.json, true);
    assert.equal(parseCliArgs(["--help"]).help, true);
    assert.equal(parseCliArgs(["-h"]).help, true);

    for (const args of [
        ["--timeout-ms", "0"],
        ["--timeout-ms", "abc"],
        ["--timeout-ms", "3600001"],
        ["--concurrency", "0"],
        ["--concurrency", "17"],
        ["--retries", "6"],
        ["--retries", "-1"],
        ["--max-tokens", "0"],
        ["--min-score", "101"],
        ["--min-score", "-1"],
        ["--min-score", "abc"],
        ["--api-key-env", "bad-name"],
        ["--base-url"],
        ["--model"],
        ["--wat"],
        ["positional"],
    ]) {
        assert.throws(() => parseCliArgs(args), CliUsageError, args.join(" "));
    }

    const keyArg = (() => {
        try {
            parseCliArgs(["--api-key", "super-secret"]);

            return "";
        } catch (error) {
            assert.ok(error instanceof CliUsageError);

            return error.message;
        }
    })();

    assert.match(keyArg, /--api-key-env/);
    assert.equal(keyArg.includes("super-secret"), false);
});

test("CLI configuration reads API keys from the named environment variable only", () => {
    const parsed = parseCliArgs([
        "--base-url",
        "http://127.0.0.1:9090/v1///",
        "--model",
        "  agent  ",
    ]);
    const withoutKey = resolveConfig(parsed, {});

    assert.equal(withoutKey.baseUrl, "http://127.0.0.1:9090/v1");
    assert.equal(withoutKey.model, "agent");
    assert.equal("apiKey" in withoutKey, false);
    assert.equal(resolveConfig(parsed, { CONFORMANCE_API_KEY: "  abc  " }).apiKey, "abc");
    assert.equal("apiKey" in resolveConfig(parsed, { CONFORMANCE_API_KEY: "   " }), false);

    const explicit = parseCliArgs([
        "--base-url",
        "http://127.0.0.1:9090/v1",
        "--model",
        "agent",
        "--api-key-env",
        "MY_KEY",
    ]);

    assert.equal(resolveConfig(explicit, { MY_KEY: "xyz" }).apiKey, "xyz");
    assert.throws(() => resolveConfig(explicit, {}), /MY_KEY is not set/);

    for (const [args, pattern] of [
        [["--model", "agent"], /Missing --base-url/],
        [["--base-url", "http://127.0.0.1:9090/v1"], /Missing --model/],
        [["--base-url", "ftp://host/v1", "--model", "agent"], /http:\/\/ or https:\/\//],
        [["--base-url", "http://u:p@host/v1", "--model", "agent"], /Put the API key/],
        [["--base-url", "http://host/v1?x=1", "--model", "agent"], /query string/],
        [["--base-url", "http://host/v1", "--model", "x".repeat(201)], /too long/],
    ] as const) {
        assert.throws(
            () => resolveConfig(parseCliArgs([...args]), {}),
            (error: unknown) => error instanceof CliUsageError && pattern.test(error.message),
        );
    }
});

function runCliProcess(
    args: string[],
    env: Record<string, string | undefined> = {},
    entry = MAIN,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [entry, ...args], {
            env: { ...process.env, CONFORMANCE_API_KEY: "", NO_COLOR: "1", ...env },
        });
        let stdout = "";
        let stderr = "";

        child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
        });
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
}

test("the CLI prints help and exits 2 with actionable configuration errors", async () => {
    const help = await runCliProcess(["--help"]);

    assert.equal(help.status, 0);
    assert.equal(help.stderr, "");
    assert.match(help.stdout, /Usage: hadal conformance --base-url URL --model MODEL/);
    assert.match(help.stdout, /node src\/conformance\/main\.ts --base-url URL --model MODEL/);
    assert.match(help.stdout, /--api-key-env NAME/);
    assert.match(help.stdout, /--min-score PERCENT/);
    assert.match(help.stdout, /never loads or starts\s+a model/);
    assert.equal(help.stdout, HELP);

    const viaBin = await runCliProcess(["conformance", "--help"], {}, BIN);

    assert.equal(viaBin.status, 0, viaBin.stderr);
    assert.equal(viaBin.stdout, HELP);

    const missing = await runCliProcess(["--model", "agent"]);

    assert.equal(missing.status, 2);
    assert.equal(missing.stdout, "");
    assert.match(missing.stderr, /Missing --base-url URL/);

    const missingEnv = await runCliProcess([
        "--base-url",
        "http://127.0.0.1:9090/v1",
        "--model",
        "agent",
        "--api-key-env",
        "CONFORMANCE_KEY_THAT_IS_NOT_SET",
    ]);

    assert.equal(missingEnv.status, 2);
    assert.match(missingEnv.stderr, /CONFORMANCE_KEY_THAT_IS_NOT_SET is not set/);

    const unsafe = await runCliProcess([
        "--base-url",
        "http://127.0.0.1:9090/v1",
        "--model",
        "agent",
        "--api-key",
        "value-that-must-not-print",
    ]);

    assert.equal(unsafe.status, 2);
    assert.match(unsafe.stderr, /--api-key-env/);
    assert.equal(unsafe.stderr.includes("value-that-must-not-print"), false);

    const direct = await runCli(["--nope"], {
        stdout: () => {},
        stderr: () => {},
    });

    assert.equal(direct, 2);
});

test("the CLI JSON output, secret handling, thinking and streaming switches work end to end", async () => {
    const mock = await startMockModel();
    const secret = "cli-secret-token-55aa";

    try {
        const result = await runCliProcess(
            [
                "--base-url",
                mock.baseUrl,
                "--model",
                "cli-model",
                "--api-key-env",
                "TEST_CLI_KEY",
                "--timeout-ms",
                "3000",
                "--concurrency",
                "3",
                "--retries",
                "0",
                "--max-tokens",
                "512",
                "--thinking",
                "--stream",
                "--min-score",
                "100",
                "--json",
            ],
            { TEST_CLI_KEY: secret },
        );

        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, "");
        assert.equal(result.stdout.includes(secret), false);
        const report = JSON.parse(result.stdout) as ConformanceReport;

        assertFullPass(report, true, "cli-model");
        assert.equal(report.baseUrl, mock.baseUrl);
        assert.equal(report.timeoutMs, 3000);
        assert.equal(report.concurrency, 3);
        assert.equal(report.retries, 0);
        assert.equal(report.maxTokens, 512);
        assert.equal(report.thinking, true);
        assert.equal(report.summary.minScore, 100);
        assert.equal(report.summary.meetsThreshold, true);
        assert.equal(mock.requests.length, 46);
        assert.equal(
            mock.requests.every((record) => record.headers.authorization === `Bearer ${secret}`),
            true,
        );
        assert.equal(
            mock.requests.every((record) => record.body.model === "cli-model"),
            true,
        );
        assert.equal(
            mock.requests.every((record) => record.body.stream === true),
            true,
        );
        assert.equal(
            mock.requests.every((record) => record.body.max_tokens === 512),
            true,
        );
    } finally {
        await mock.close();
    }
});

test("the CLI exits 1 below --min-score, prints human and JSON reports, and stays clean on errors", async () => {
    const mock = await startMockModel({ override: partialOverride });

    try {
        const humanPass = await runCliProcess([
            "--base-url",
            mock.baseUrl,
            "--model",
            "partial-model",
            "--concurrency",
            "4",
            "--retries",
            "0",
            "--min-score",
            "80",
        ]);

        assert.equal(humanPass.status, 0, humanPass.stderr);
        assert.equal(humanPass.stderr, "");
        assert.match(humanPass.stdout, /35\/40 passed \(87\.5%\)/);
        assert.match(humanPass.stdout, /51 \(49 valid, 1 malformed\)/);
        assert.match(humanPass.stdout, /87\.5% vs 80% -> PASS/);
        assert.match(humanPass.stdout, /nested-http-headers-body \[nested\]:/);
        assert.equal(humanPass.stdout.includes("partial-model @"), true);

        const jsonFail = await runCliProcess([
            "--base-url",
            mock.baseUrl,
            "--model",
            "partial-model",
            "--concurrency",
            "4",
            "--retries",
            "0",
            "--min-score",
            "90",
            "--json",
        ]);

        assert.equal(jsonFail.status, 1);
        assert.equal(jsonFail.stderr, "");
        const report = JSON.parse(jsonFail.stdout) as ConformanceReport;

        assert.equal(report.summary.passed, 35);
        assert.equal(report.summary.failed, 5);
        assert.equal(report.summary.passPercent, 87.5);
        assert.equal(report.summary.validCalls, 49);
        assert.equal(report.summary.malformedCalls, 1);
        assert.equal(report.summary.minScore, 90);
        assert.equal(report.summary.meetsThreshold, false);
    } finally {
        await mock.close();
    }
});
