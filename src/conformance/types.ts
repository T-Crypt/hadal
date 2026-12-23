/**
 * The pieces of HADAL's tool-call conformance suite: scripted OpenAI-compatible requests, their expected tool calls,
 * and the report the runner and CLI produce. Nothing here touches the app or the network.
 */

export type JsonPrimitive = string | number | boolean | null;

export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

/** The scenario groups the plan names: one call, parallel calls, nested arguments, hard strings, unicode, thinking, recovery. */
export type ConformanceCategory =
    "single" | "parallel" | "nested" | "strings" | "unicode" | "thinking" | "recovery";

export const CONFORMANCE_CATEGORIES: readonly ConformanceCategory[] = [
    "single",
    "parallel",
    "nested",
    "strings",
    "unicode",
    "thinking",
    "recovery",
];

/** A tool offered to the model, as an OpenAI chat-completions function tool's function. */
export interface ConformanceTool {
    name: string;
    description: string;
    parameters: JsonObject;
}

export interface ChatToolCall {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
}

/** A message HADAL sends in the OpenAI chat-completions protocol. */
export interface ChatMessage {
    role: "system" | "user" | "assistant" | "tool";
    content?: string | null;
    tool_calls?: ChatToolCall[];
    tool_call_id?: string;
    reasoning_content?: string;
}

/**
 * One assertion on an expected tool-call argument. `exact` compares JSON values deeply (object key order and JSON
 * formatting do not matter). `collapsed` trims and collapses runs of whitespace in a string. `contains` and `regex`
 * are looser alternatives for text where only part is checked.
 */
export type ArgMatcher =
    | { match: "exact"; value: JsonValue }
    | { match: "collapsed"; value: string }
    | { match: "contains"; value: string }
    | { match: "regex"; pattern: string; flags?: string };

export interface ExpectedCall {
    name: string;
    /** Fields to assert on the decoded JSON arguments; fields left out are still checked by the tool's JSON Schema. */
    args?: Record<string, ArgMatcher>;
}

export interface ScenarioTurn {
    expected: ExpectedCall[];
    /** For a turn before the last: the tool error result returned to the model for each call it made in this turn. */
    toolError?: string;
}

export interface ConformanceScenario {
    id: string;
    category: ConformanceCategory;
    messages: ChatMessage[];
    tools: ConformanceTool[];
    turns: ScenarioTurn[];
}

export interface ConformanceConfig {
    baseUrl: string;
    model: string;
    /** Bearer token, when the endpoint needs one. Read from the environment by the CLI, never from an argument. */
    apiKey?: string;
    timeoutMs: number;
    concurrency: number;
    retries: number;
    stream: boolean;
    thinking: boolean;
    maxTokens?: number;
    /** Minimum pass percentage for a passing gate, 0 to 100. Absent means no gate. */
    minScore?: number;
}

export interface CategorySummary {
    scenarios: number;
    passed: number;
    failed: number;
    passPercent: number;
    calls: number;
    validCalls: number;
    malformedCalls: number;
}

export interface ConformanceSummary extends CategorySummary {
    minScore: number | null;
    meetsThreshold: boolean | null;
}

export interface ScenarioResult {
    id: string;
    category: ConformanceCategory;
    status: "pass" | "fail";
    calls: number;
    validCalls: number;
    malformedCalls: number;
    durationMs: number;
    failures: string[];
}

/** The stable machine-readable result of one run, printed by `--json` and kept for later ledgers. */
export interface ConformanceReport {
    schemaVersion: 1;
    model: string;
    baseUrl: string;
    stream: boolean;
    thinking: boolean;
    maxTokens: number | null;
    timeoutMs: number;
    concurrency: number;
    retries: number;
    startedAt: string;
    durationMs: number;
    summary: ConformanceSummary;
    categories: Record<ConformanceCategory, CategorySummary>;
    scenarios: ScenarioResult[];
}
