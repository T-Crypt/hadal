/** Think-tag escaping and the loop guard: a model that loops is stopped early, one that does not is left alone. */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import {
    type AssistantMessage,
    type AssistantMessageEvent,
    type AssistantMessageEventStream,
    createAssistantMessageEventStream,
} from "@earendil-works/pi-ai";
import {
    distinctShare,
    escapeChatPayload,
    cutPoint,
    escapeThinkTags,
    installThinkGuard,
    LOOP_RATIO,
    loopReason,
    MAX_TEXT_CHARS,
    THINK_TAG_NOTE,
    usesThinkTags,
} from "../src/server/think-guard.ts";

const usage = {
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function message(content: AssistantMessage["content"]): AssistantMessage {
    return {
        role: "assistant",
        content,
        api: "openai-completions",
        provider: "faux",
        model: "faux-1",
        usage,
        stopReason: "stop",
        timestamp: Date.now(),
    };
}

const deepseek = {
    id: "deepseek-v4.1-flash",
    api: "openai-completions",
    provider: "opencode-go",
    compat: { thinkingFormat: "deepseek" },
};
const other = { id: "qwen3.8-flash", api: "openai-completions", provider: "local" };

const prose = (words: number) =>
    Array.from(
        { length: words },
        (_, index) => `word${index} ${["alpha", "beta", "gamma", "delta"][index % 4]}`,
    ).join(" ");
const LOOP =
    "Let me update wrapper and run. Then search quantcheck. Then reply with research findings and current status. ";

/** A runtime whose stream sends `pieces` as text deltas, then done; records the signal it was given and the payload. */
function runtime(pieces: string[], kind: "text" | "thinking" = "text") {
    const seen: { signal?: AbortSignal; payload?: unknown; sent: number } = { sent: 0 };
    const models = {
        streamSimple: (
            _model: unknown,
            _context: unknown,
            options?: {
                signal?: AbortSignal;
                onPayload?: (p: unknown, m: unknown) => Promise<unknown>;
            },
        ) => {
            const stream = createAssistantMessageEventStream();

            seen.signal = options?.signal;

            void (async () => {
                const body = {
                    model: "x",
                    messages: [
                        { role: "system", content: "sys" },
                        { role: "tool", content: "quote \\texttt{</think>} here" },
                    ],
                };

                seen.payload = (await options?.onPayload?.(body, _model)) ?? body;
                let text = "";

                stream.push({ type: "start", partial: message([]) });

                for (const piece of pieces) {
                    if (seen.signal?.aborted) {
                        stream.push({
                            type: "error",
                            reason: "aborted",
                            error: { ...message([]), stopReason: "aborted" },
                        });

                        return;
                    }

                    text += piece;
                    seen.sent++;
                    const part =
                        kind === "text"
                            ? { type: "text" as const, text }
                            : { type: "thinking" as const, thinking: text };
                    const event = {
                        type: `${kind}_delta`,
                        contentIndex: 0,
                        delta: piece,
                        partial: message([part]),
                    } as AssistantMessageEvent;

                    stream.push(event);
                    await Promise.resolve();
                }

                const part =
                    kind === "text"
                        ? { type: "text" as const, text }
                        : { type: "thinking" as const, thinking: text };
                const final = message([part]);

                stream.push({ type: "done", reason: "stop", message: final });
            })();

            return stream;
        },
    };
    const lines: string[] = [];

    installThinkGuard(models as never, (line) => lines.push(line));

    return {
        call: (model: unknown, options: object = {}) =>
            (
                models.streamSimple as (
                    m: unknown,
                    c: unknown,
                    o?: object,
                ) => AssistantMessageEventStream
            )(model, { messages: [] }, options),
        seen,
        lines,
    };
}

async function drain(stream: AssistantMessageEventStream) {
    const events: AssistantMessageEvent[] = [];

    for await (const event of stream) {
        events.push(event);
    }

    return { events, result: await stream.result() };
}

test("think tags are escaped for DeepSeek-format models and the note joins the system message", () => {
    assert.equal(
        escapeThinkTags("a <think>b</think> c </THINK>"),
        "a &lt;think&gt;b&lt;/think&gt; c &lt;/THINK&gt;",
    );
    assert.equal(usesThinkTags(deepseek), true);
    assert.equal(usesThinkTags(other), false);

    const out = escapeChatPayload({
        model: "m",
        messages: [
            { role: "system", content: "base" },
            { role: "tool", content: "emits the end-of-thinking token (\\texttt{</think>})" },
            {
                role: "assistant",
                content: null,
                tool_calls: [{ function: { arguments: '{"q":"</think>"}' } }],
            },
        ],
    }) as {
        model: string;
        messages: { content: unknown; tool_calls?: { function: { arguments: string } }[] }[];
    };

    assert.equal(out.model, "m");
    assert.equal(out.messages[0]!.content, `base\n\n${THINK_TAG_NOTE}`);
    assert.match(String(out.messages[1]!.content), /\\texttt\{&lt;\/think&gt;\}/);
    assert.equal(out.messages[2]!.tool_calls![0]!.function.arguments, '{"q":"&lt;/think&gt;"}');
    assert.doesNotMatch(JSON.stringify(out), /<\/?think>/);
    assert.equal(escapeChatPayload({ prompt: "not chat" }), undefined);
});

test("the note is the same whether or not a tag is present, so the prompt prefix stays put", () => {
    const a = escapeChatPayload({
        messages: [
            { role: "system", content: "s" },
            { role: "user", content: "hi" },
        ],
    }) as { messages: { content: string }[] };
    const b = escapeChatPayload({
        messages: [
            { role: "system", content: "s" },
            { role: "user", content: "<think>" },
        ],
    }) as { messages: { content: string }[] };

    assert.equal(a.messages[0]!.content, b.messages[0]!.content);
});

test("the loop score separates repetition from prose, code and tables", () => {
    assert.ok(distinctShare(LOOP.repeat(40)) < 0.1);
    assert.equal(distinctShare(prose(500)), 1);
    const table = Array.from(
        { length: 80 },
        (_, row) => `| run ${row} | ${177 + row * 0.3} | ${206 + row} | ok |`,
    ).join("\n");

    assert.ok(distinctShare(table) > LOOP_RATIO, `table scored ${distinctShare(table)}`);
    assert.equal(loopReason(prose(500), "text"), undefined);
    assert.match(loopReason(LOOP.repeat(40), "text")!, /repeated itself/);
    assert.match(loopReason("x ".repeat(MAX_TEXT_CHARS), "text")!, /passed/);
});

test("a looping answer is stopped early, cut, noted and ended as a normal answer", async () => {
    const head = prose(120);
    const { call, seen, lines } = runtime([head, ...Array.from({ length: 2000 }, () => LOOP)]);
    const { events, result } = await drain(call(deepseek));

    assert.ok(seen.signal?.aborted, "the request was stopped");
    assert.ok(seen.sent < 300, `stopped after ${seen.sent} of 2001 pieces`);
    assert.equal(result.stopReason, "stop");
    assert.equal(events.at(-1)?.type, "done");
    const text = result.content.map((part) => (part.type === "text" ? part.text : "")).join("");

    assert.ok(text.startsWith(head));
    assert.ok(
        text.split(LOOP.trim()).length <= 2,
        "the repeated passage was cut to at most one copy",
    );
    assert.match(text, /HADAL stopped this answer/);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(JSON.stringify(seen.payload), /<\/think>/);
});

test("a looping thought is stopped too", async () => {
    const { call, seen } = runtime(
        Array.from({ length: 2000 }, () => "Let me run. OK. Let me go. Writing. "),
        "thinking",
    );
    const { result } = await drain(call(other));

    assert.ok(seen.signal?.aborted);
    assert.equal(result.stopReason, "stop");
    assert.match(JSON.stringify(result.content), /HADAL stopped this answer/);
});

test("a long answer that does not loop goes through untouched, and other models' payloads are not rewritten", async () => {
    const pieces = Array.from(
        { length: 60 },
        (_, index) => `${prose(30).replace(/word/g, `w${index}_`)} `,
    );
    const { call, seen, lines } = runtime(pieces);
    const { result } = await drain(call(other));

    assert.equal(seen.signal?.aborted, false);
    assert.equal(seen.sent, 60);
    assert.equal(result.content.length, 1);
    assert.doesNotMatch(JSON.stringify(result.content), /HADAL stopped/);
    assert.deepEqual(lines, []);
    assert.match(JSON.stringify(seen.payload), /<\/think>/);
});

test("a caller's abort still reaches the provider", async () => {
    const { call, seen, lines } = runtime(Array.from({ length: 50 }, () => "piece "));
    const controller = new AbortController();

    controller.abort();
    const { result } = await drain(call(other, { signal: controller.signal }));

    assert.equal(seen.signal?.aborted, true);
    assert.equal(result.stopReason, "aborted");
    assert.deepEqual(lines, []);
});

// The real runaway answer of 2026-12-08, when a copy is at hand (not in the repo: it is a private transcript).
const sample = process.env.THINK_GUARD_SAMPLE;

test(
    "the 2026-12-08 runaway answer is caught within its first 20 KB",
    { skip: !sample || !existsSync(sample) },
    () => {
        const text = readFileSync(sample!, "utf8");
        let caught: number | undefined;

        for (let end = 1000; end <= text.length; end += 1000) {
            if (loopReason(text.slice(0, end), "text") !== undefined) {
                caught = end;
                break;
            }
        }

        assert.ok(
            caught !== undefined && caught <= 20_000,
            `caught at ${caught} of ${text.length}`,
        );
        const kept = text.slice(0, cutPoint(text.slice(0, caught)));

        assert.ok(kept.length < caught * 0.9, `kept ${kept.length} of ${caught}`);
        assert.ok(
            kept.split("Then search quantcheck").length <= 3,
            "at most a copy or two of the loop survive the cut",
        );
    },
);
