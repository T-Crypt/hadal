/**
 * Runs conformance scenarios against one OpenAI-compatible endpoint, with bounded worker concurrency, validates
 * emitted tool calls against the scenarios' schemas and expectations, and summarizes the score, valid/malformed
 * calls and per-category results.
 */
import {
    buildChatRequest,
    cleanText,
    errorMessage,
    parseToolArguments,
    requestCompletion,
    type ProtocolReply,
    type RawToolCall,
} from "./protocol.ts";
import { brief, describeMatcher, matchArg, validateSchema } from "./schema.ts";
import { SCENARIOS } from "./scenarios.ts";
import {
    CONFORMANCE_CATEGORIES,
    type CategorySummary,
    type ChatMessage,
    type ChatToolCall,
    type ConformanceCategory,
    type ConformanceConfig,
    type ConformanceReport,
    type ConformanceScenario,
    type ConformanceSummary,
    type ExpectedCall,
    type JsonValue,
    type ScenarioResult,
    type ScenarioTurn,
} from "./types.ts";

interface EvaluatedCall {
    raw: RawToolCall;
    args?: Record<string, JsonValue>;
    malformed: boolean;
}

interface Tally {
    calls: number;
    validCalls: number;
    malformedCalls: number;
}

function pairErrors(expected: ExpectedCall, actual: EvaluatedCall): string[] {
    const errors: string[] = [];

    if (expected.name !== actual.raw.name) {
        errors.push(`expected tool "${expected.name}", got "${actual.raw.name || "(none)"}"`);
    }

    for (const [field, matcher] of Object.entries(expected.args ?? {})) {
        if (actual.args === undefined || !Object.hasOwn(actual.args, field)) {
            errors.push(`arguments.${field}: missing (expected ${describeMatcher(matcher)})`);

            continue;
        }

        if (!matchArg(matcher, actual.args[field])) {
            errors.push(
                `arguments.${field}: expected ${describeMatcher(matcher)}, got ${brief(actual.args[field])}`,
            );
        }
    }

    return errors;
}

/** Match expected calls to actual calls, order-independently, and return the fewest mismatches found. */
function matchExpectedCalls(expected: ExpectedCall[], actual: EvaluatedCall[]): string[] {
    if (expected.length === 1 && actual.length === 1) {
        return pairErrors(expected[0]!, actual[0]!);
    }

    const used = new Array<boolean>(actual.length).fill(false);
    let best: string[] | undefined;

    const search = (index: number, errors: string[]): void => {
        if (best !== undefined && errors.length >= best.length) {
            return;
        }

        if (index === expected.length) {
            best = errors;

            return;
        }

        for (let slot = 0; slot < actual.length; slot++) {
            if (used[slot] === true) {
                continue;
            }

            used[slot] = true;
            const pair = pairErrors(expected[index]!, actual[slot]!);

            search(index + 1, [...errors, ...pair]);
            used[slot] = false;
        }
    };

    search(0, []);

    return best ?? ["tool calls did not match the expected calls"];
}

function evaluateCalls(
    scenario: ConformanceScenario,
    reply: ProtocolReply,
    tally: Tally,
    failures: string[],
): EvaluatedCall[] {
    const tools = new Map(scenario.tools.map((tool) => [tool.name, tool]));
    const evaluated: EvaluatedCall[] = [];

    for (const [index, raw] of reply.toolCalls.entries()) {
        tally.calls++;
        const label =
            raw.name === ""
                ? `call ${String(index + 1)}`
                : `call ${String(index + 1)} (${raw.name})`;
        const parsed = parseToolArguments(raw.argumentsText);

        if (parsed.error !== undefined) {
            tally.malformedCalls++;
            failures.push(`${label}: malformed tool arguments: ${parsed.error}`);
            evaluated.push({ raw, malformed: true });

            continue;
        }

        const tool = tools.get(raw.name);

        if (tool === undefined) {
            failures.push(`${label}: unknown tool "${raw.name}"`);
            evaluated.push({ raw, args: parsed.args, malformed: false });

            continue;
        }

        const schemaErrors = validateSchema(tool.parameters, parsed.args);

        if (schemaErrors.length > 0) {
            failures.push(`${label}: schema violation: ${schemaErrors.slice(0, 3).join("; ")}`);
            evaluated.push({ raw, args: parsed.args, malformed: false });

            continue;
        }

        tally.validCalls++;
        evaluated.push({ raw, args: parsed.args, malformed: false });
    }

    return evaluated;
}

function noCallFailure(reply: ProtocolReply, apiKey: string | undefined): string {
    if (reply.refusal !== undefined && reply.refusal !== "") {
        return `model refused: ${cleanText(reply.refusal, apiKey, 160)}`;
    }

    const reason =
        reply.finishReason === "length"
            ? "finish_reason=length (token limit reached before a tool call)"
            : reply.finishReason === undefined
              ? "no finish_reason"
              : `finish_reason=${reply.finishReason}`;
    const text = cleanText(reply.content, apiKey, 100);

    return `no tool call in response (${reason}${text === "" ? "" : `, content="${text}"`})`;
}

function appendRecoveryHistory(
    conversation: ChatMessage[],
    reply: ProtocolReply,
    turn: ScenarioTurn,
    turnIndex: number,
): void {
    const calls: ChatToolCall[] = reply.toolCalls.map((raw, index) => ({
        id:
            raw.id !== undefined && raw.id !== ""
                ? raw.id
                : `call_${String(turnIndex + 1)}_${String(index)}`,
        type: "function",
        function: {
            name: raw.name,
            arguments: raw.argumentsText ?? "{}",
        },
    }));

    conversation.push({
        role: "assistant",
        content: reply.content === "" ? null : reply.content,
        tool_calls: calls,
    });

    for (const entry of calls) {
        conversation.push({
            role: "tool",
            tool_call_id: entry.id,
            content: turn.toolError ?? "Tool failed.",
        });
    }
}

/** Run one scenario, including its follow-up turns after tool errors. HTTP and protocol failures fail that scenario. */
export async function runScenario(
    scenario: ConformanceScenario,
    config: ConformanceConfig,
): Promise<ScenarioResult> {
    const started = performance.now();
    const tally: Tally = { calls: 0, validCalls: 0, malformedCalls: 0 };
    const failures: string[] = [];
    const conversation: ChatMessage[] = scenario.messages.map((message) => ({ ...message }));

    for (const [turnIndex, turn] of scenario.turns.entries()) {
        let reply: ProtocolReply;

        try {
            reply = await requestCompletion(
                config,
                buildChatRequest({
                    model: config.model,
                    messages: conversation,
                    tools: scenario.tools,
                    stream: config.stream,
                    thinking: config.thinking,
                    ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
                }),
            );
        } catch (error) {
            failures.push(
                `turn ${String(turnIndex + 1)}: ${cleanText(errorMessage(error), config.apiKey, 260)}`,
            );

            break;
        }

        const turnFailures: string[] = [];
        const evaluated = evaluateCalls(scenario, reply, tally, turnFailures);
        const hasCalls = reply.toolCalls.length > 0;

        if (!hasCalls) {
            turnFailures.push(noCallFailure(reply, config.apiKey));
        } else {
            if (evaluated.length !== turn.expected.length) {
                turnFailures.push(
                    `expected ${String(turn.expected.length)} tool call(s), got ${String(evaluated.length)}`,
                );
            } else {
                const mismatches = matchExpectedCalls(turn.expected, evaluated);

                if (mismatches.length > 0) {
                    turnFailures.push(...mismatches);
                }
            }
        }

        for (const failure of turnFailures) {
            failures.push(
                `turn ${String(turnIndex + 1)}: ${cleanText(failure, config.apiKey, 260)}`,
            );
        }

        if (turnIndex < scenario.turns.length - 1) {
            if (!hasCalls) {
                break;
            }

            appendRecoveryHistory(conversation, reply, turn, turnIndex);
        }
    }

    const uniqueFailures = [...new Set(failures)];

    return {
        id: scenario.id,
        category: scenario.category,
        status: uniqueFailures.length === 0 ? "pass" : "fail",
        calls: tally.calls,
        validCalls: tally.validCalls,
        malformedCalls: tally.malformedCalls,
        durationMs: Math.round(performance.now() - started),
        failures: uniqueFailures.slice(0, 12),
    };
}

function passPercent(passed: number, total: number): number {
    if (total <= 0) {
        return 0;
    }

    return Math.round((passed / total) * 10_000) / 100;
}

function emptyCategory(): CategorySummary {
    return {
        scenarios: 0,
        passed: 0,
        failed: 0,
        passPercent: 0,
        calls: 0,
        validCalls: 0,
        malformedCalls: 0,
    };
}

function addToCategory(category: CategorySummary, result: ScenarioResult): void {
    category.scenarios++;
    category.passed += result.status === "pass" ? 1 : 0;
    category.failed += result.status === "fail" ? 1 : 0;
    category.calls += result.calls;
    category.validCalls += result.validCalls;
    category.malformedCalls += result.malformedCalls;
}

/** Run every scenario through a bounded worker pool, preserving scenario order in the report. */
export async function runConformance(
    config: ConformanceConfig,
    scenarios: readonly ConformanceScenario[] = SCENARIOS,
): Promise<ConformanceReport> {
    const startedAt = new Date().toISOString();
    const started = performance.now();
    const results = new Array<ScenarioResult>(scenarios.length);
    const concurrency = Math.max(1, Math.min(config.concurrency, scenarios.length || 1));
    let next = 0;

    const worker = async (): Promise<void> => {
        for (;;) {
            const index = next;

            next++;

            if (index >= scenarios.length) {
                return;
            }

            const scenario = scenarios[index]!;

            results[index] = await runScenario(scenario, config);
        }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));

    const categories = Object.fromEntries(
        CONFORMANCE_CATEGORIES.map((category) => [category, emptyCategory()]),
    ) as Record<ConformanceCategory, CategorySummary>;

    for (const result of results) {
        addToCategory(categories[result.category], result);
    }

    for (const category of Object.values(categories)) {
        category.passPercent = passPercent(category.passed, category.scenarios);
    }

    const total: CategorySummary = emptyCategory();

    for (const category of Object.values(categories)) {
        total.scenarios += category.scenarios;
        total.passed += category.passed;
        total.failed += category.failed;
        total.calls += category.calls;
        total.validCalls += category.validCalls;
        total.malformedCalls += category.malformedCalls;
    }

    total.passPercent = passPercent(total.passed, total.scenarios);

    const minScore = config.minScore ?? null;
    const meetsThreshold =
        minScore === null
            ? null
            : total.scenarios > 0 && total.passed * 100 >= minScore * total.scenarios;

    const summary: ConformanceSummary = {
        ...total,
        minScore,
        meetsThreshold,
    };

    return {
        schemaVersion: 1,
        model: config.model,
        baseUrl: config.baseUrl,
        stream: config.stream,
        thinking: config.thinking,
        maxTokens: config.maxTokens ?? null,
        timeoutMs: config.timeoutMs,
        concurrency,
        retries: config.retries,
        startedAt,
        durationMs: Math.round(performance.now() - started),
        summary,
        categories,
        scenarios: results,
    };
}

/** Concise human-readable report: score, malformed calls, category breakdown, failed scenarios and gate result. */
export function formatReport(report: ConformanceReport): string {
    const { summary } = report;
    const lines: string[] = [
        `HADAL tool-call conformance: ${report.model} @ ${report.baseUrl} (${report.stream ? "streaming" : "non-streaming"}${report.thinking ? ", thinking on" : ""})`,
        `Scenarios: ${String(summary.passed)}/${String(summary.scenarios)} passed (${String(summary.passPercent)}%) | calls: ${String(summary.calls)} (${String(summary.validCalls)} valid, ${String(summary.malformedCalls)} malformed)`,
        "Categories:",
    ];

    for (const category of CONFORMANCE_CATEGORIES) {
        const entry = report.categories[category];

        lines.push(
            `  ${category.padEnd(9)} ${String(entry.passed).padStart(2)}/${String(entry.scenarios).padEnd(2)} (${String(entry.passPercent)}%)  calls ${String(entry.calls)}, malformed ${String(entry.malformedCalls)}`,
        );
    }

    const failed = report.scenarios.filter((scenario) => scenario.status === "fail");

    if (failed.length === 0) {
        lines.push("Failures: none");
    } else {
        lines.push(`Failures (${String(failed.length)}):`);

        for (const scenario of failed) {
            lines.push(
                `  ${scenario.id} [${scenario.category}]: ${scenario.failures[0] ?? "failed"}`,
            );
        }
    }

    if (summary.minScore === null) {
        lines.push("Threshold: none (set --min-score N to gate a role)");
    } else {
        lines.push(
            `Threshold: ${String(summary.passPercent)}% vs ${String(summary.minScore)}% -> ${summary.meetsThreshold === true ? "PASS" : "FAIL"}`,
        );
    }

    return `${lines.join("\n")}\n`;
}
