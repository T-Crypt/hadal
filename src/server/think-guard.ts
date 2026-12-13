/**
 * Think-tag escaping and a loop guard for model streams.
 *
 * Why: a reasoning model whose provider splits thinking from the answer on the literal `</think>` text ends its
 * thinking the moment it writes that tag. DeepSeek V4.1 Flash (opencode-go) does it when a tool result quotes the tag,
 * as an arXiv abstract about end-of-thinking tokens does: the model quotes it while thinking, the provider closes the
 * thinking block, and the model, still thinking, rambles in the visible answer until it repeats one line forever. One
 * such answer streamed 854 KB before it was stopped, and HADAL grew to 17.5 GB of memory (2026-12-08).
 *
 * Two parts, both on every stream:
 * - Escaping (DeepSeek-format models only). In the provider payload, `<think>` and `</think>` in any message become
 *   `&lt;think&gt;` and `&lt;/think&gt;`, and the system message says why and asks the model never to write the tags.
 *   The model then never sees a tag to copy. The rewrite is deterministic, so the prompt cache still holds.
 * - Loop guard (every model). While the answer streams, the last 240 words of each thinking or text part are scored by
 *   how many of their word 4-grams are distinct. Measured on 989 long parts from HADAL's own history: every part under
 *   0.47 was a model repeating itself, and the lowest real text (a results table) was 0.65. Under 0.45, or past a hard
 *   size cap, the guard stops the request and ends the answer itself: the repeated tail is cut, a note says why, and the
 *   run ends normally, so nothing retries the loop and the transcript does not keep it.
 */
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEvent,
    type AssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";

type StreamSimple = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

const TAG = /<(\/?)(think)>/gi;

export const THINK_TAG_NOTE =
    "Note from HADAL: in this conversation the reasoning tags are written as &lt;think&gt; and &lt;/think&gt;. " +
    "Never write the literal tags yourself, in thinking or in an answer: the provider would end your thinking there. " +
    'Say "the end-of-thinking tag" instead.';

/** Words scored at each check, the n-gram size, and the distinct share under which a part counts as a loop. */
export const WINDOW_WORDS = 240;
const GRAM = 4;

export const LOOP_RATIO = 0.45;
/** New characters in a part between two checks. */
const CHECK_EVERY = 1000;

/** Hard caps per part, whatever the score: no real answer part is this long. */
export const MAX_TEXT_CHARS = 200_000;
export const MAX_THINKING_CHARS = 400_000;
/** Longest repeated passage, in words, the cut looks for. */
const PERIOD_MAX = 150;
/** Kept of a looping part, at most, ahead of the note. */
const KEEP_MAX = 20_000;

/** Models whose provider splits reasoning on the literal tags. */
export function usesThinkTags(model: Pick<Model<Api>, "id"> & { compat?: unknown }): boolean {
    const compat = (model.compat ?? {}) as { thinkingFormat?: unknown };

    return compat.thinkingFormat === "deepseek" || /deepseek/i.test(model.id);
}

export function escapeThinkTags(text: string): string {
    return text.replace(TAG, "&lt;$1$2&gt;");
}

function escapeDeep(value: unknown): unknown {
    if (typeof value === "string") {
        return escapeThinkTags(value);
    }

    if (Array.isArray(value)) {
        return value.map(escapeDeep);
    }

    if (value !== null && typeof value === "object") {
        return Object.fromEntries(
            Object.entries(value).map(([key, inner]) => [key, escapeDeep(inner)]),
        );
    }

    return value;
}

type ChatMessage = { role?: unknown; content?: unknown };

/**
 * An OpenAI-chat payload with every think tag in its messages escaped and the note on its system message. Undefined
 * when the payload is not a chat payload. Always returns the note, so the system prompt does not change between
 * requests of one conversation.
 */
export function escapeChatPayload(payload: unknown): unknown {
    if (
        payload === null ||
        typeof payload !== "object" ||
        !Array.isArray((payload as { messages?: unknown }).messages)
    ) {
        return undefined;
    }

    const body = payload as { messages: ChatMessage[] };
    const messages = (
        JSON.stringify(body.messages).match(TAG) ? escapeDeep(body.messages) : body.messages
    ) as ChatMessage[];
    const system = messages.findIndex(
        (message) => message.role === "system" || message.role === "developer",
    );
    let withNote: ChatMessage[];

    if (system < 0) {
        withNote = [{ role: "system", content: THINK_TAG_NOTE }, ...messages];
    } else {
        const head = messages[system]!;
        const content =
            typeof head.content === "string"
                ? `${head.content}\n\n${THINK_TAG_NOTE}`
                : Array.isArray(head.content)
                  ? [...head.content, { type: "text", text: THINK_TAG_NOTE }]
                  : THINK_TAG_NOTE;

        withNote = messages.map((message, index) =>
            index === system ? { ...message, content } : message,
        );
    }

    return { ...body, messages: withNote };
}

/** Share of distinct word 4-grams in the last `WINDOW_WORDS` words; 1 when there are fewer words than that. */
export function distinctShare(text: string): number {
    const words = text
        .slice(-WINDOW_WORDS * 40)
        .split(/\s+/)
        .filter(Boolean)
        .slice(-WINDOW_WORDS);

    if (words.length < WINDOW_WORDS) {
        return 1;
    }

    const grams = new Set<string>();
    const total = words.length - GRAM + 1;

    for (let index = 0; index < total; index++) {
        grams.add(words.slice(index, index + GRAM).join(" "));
    }

    return grams.size / total;
}

/** Why a part must stop, or undefined. `kind` picks the cap. */
export function loopReason(text: string, kind: "text" | "thinking"): string | undefined {
    const cap = kind === "text" ? MAX_TEXT_CHARS : MAX_THINKING_CHARS;

    if (text.length > cap) {
        return `its ${kind} passed ${cap.toLocaleString("en-US")} characters`;
    }

    const share = distinctShare(text);

    return share < LOOP_RATIO
        ? `it repeated itself (${Math.round(share * 100)}% distinct phrases in its last ${WINDOW_WORDS} words)`
        : undefined;
}

/**
 * Where the repeating tail of a part starts: walking back from the end, the first word whose 4-gram does not come
 * again later, once eight such words in a row show the repetition is behind us. The first `PERIOD_MAX` words back are
 * always walked, so a repeated passage longer than eight words is seen to repeat. At most `KEEP_MAX`.
 */
export function cutPoint(text: string): number {
    const words = [...text.slice(-WINDOW_WORDS * 3 * 40).matchAll(/\S+/g)].slice(-WINDOW_WORDS * 3);
    const base = text.length - Math.min(text.length, WINDOW_WORDS * 3 * 40);
    const later = new Set<string>();
    let start = words.length;
    let fresh = 0;

    for (
        let index = words.length - GRAM;
        index >= 0 && (fresh < 8 || index > words.length - PERIOD_MAX);
        index--
    ) {
        const gram = words
            .slice(index, index + GRAM)
            .map((word) => word[0])
            .join(" ");

        if (later.has(gram)) {
            start = index;
            fresh = 0;
        } else {
            fresh++;
        }

        later.add(gram);
    }

    const at = start < words.length ? base + words[start]!.index! : text.length;

    return Math.min(at, KEEP_MAX);
}

type Part = AssistantMessage["content"][number];

/** The answer the guard ends with: parts up to the looping one, its head, and a note. No partial tool calls. */
export function stoppedAnswer(
    partial: AssistantMessage,
    index: number,
    reason: string,
): AssistantMessage {
    const kept: Part[] = [];

    partial.content.forEach((part, at) => {
        if (at > index || part.type === "toolCall") {
            return;
        }

        if (at < index) {
            kept.push(part);

            return;
        }

        if (part.type === "text") {
            kept.push({ ...part, text: part.text.slice(0, cutPoint(part.text)) });
        } else if (part.type === "thinking") {
            kept.push({ ...part, thinking: part.thinking.slice(0, cutPoint(part.thinking)) });
        }
    });

    const note =
        `[HADAL stopped this answer: ${reason}. The repeated part was cut. ` +
        "Send a new message to go on; asking for a shorter step, or another model, usually helps.]";

    kept.push({ type: "text", text: note });

    return { ...partial, content: kept, stopReason: "stop" };
}

/** Guard one stream: forward it, and end it ourselves when a part loops. */
export function guardStream(
    model: Pick<Model<Api>, "api" | "provider" | "id">,
    stream: AssistantMessageEventStream,
    stop: () => void,
    log: (line: string) => void,
    label: string,
): AssistantMessageEventStream {
    const guarded = createAssistantMessageEventStream();
    const checkedAt = new Map<number, number>();

    void (async () => {
        try {
            for await (const event of stream) {
                const stopped = check(event);

                if (stopped !== undefined) {
                    stop();
                    void stream.result().catch(() => undefined);
                    log(`Loop guard stopped ${label}: ${stopped.reason}`);
                    const message = stoppedAnswer(stopped.partial, stopped.index, stopped.reason);

                    guarded.push({
                        type: "done",
                        reason: "stop",
                        message,
                    } as AssistantMessageEvent);
                    guarded.end(message);

                    return;
                }

                guarded.push(event);
            }

            guarded.end(await stream.result());
        } catch (error) {
            // The inner stream broke without a terminal event: end with one, so the waiting generation does not hang.
            guarded.push({
                type: "error",
                reason: "error",
                error: {
                    role: "assistant",
                    content: [],
                    api: model.api,
                    provider: model.provider,
                    model: model.id,
                    usage: {
                        input: 0,
                        output: 0,
                        cacheRead: 0,
                        cacheWrite: 0,
                        totalTokens: 0,
                        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                    },
                    stopReason: "error",
                    errorMessage: String(error),
                    timestamp: Date.now(),
                } as AssistantMessage,
            } as AssistantMessageEvent);
        }
    })();

    function check(event: AssistantMessageEvent) {
        if (event.type !== "text_delta" && event.type !== "thinking_delta") {
            return undefined;
        }

        const part = event.partial.content[event.contentIndex];
        const text =
            part?.type === "text"
                ? part.text
                : part?.type === "thinking"
                  ? part.thinking
                  : undefined;

        if (
            text === undefined ||
            text.length - (checkedAt.get(event.contentIndex) ?? 0) < CHECK_EVERY
        ) {
            return undefined;
        }

        checkedAt.set(event.contentIndex, text.length);
        const reason = loopReason(text, part!.type === "text" ? "text" : "thinking");

        return reason === undefined
            ? undefined
            : { reason, partial: event.partial, index: event.contentIndex };
    }

    return guarded;
}

/** Wrap the model runtime's `streamSimple` in place: escape think tags for DeepSeek-format chat models, guard every stream. */
export function installThinkGuard(
    models: { streamSimple: StreamSimple },
    log: (line: string) => void,
): void {
    const underlying = models.streamSimple.bind(models);

    models.streamSimple = (model, context, options) => {
        const controller = new AbortController();
        const outer = options?.signal;

        if (outer?.aborted) {
            controller.abort(outer.reason);
        } else {
            outer?.addEventListener("abort", () => controller.abort(outer.reason), { once: true });
        }

        // Only OpenAI-chat payloads carry the system prompt as a message the note can join.
        const escape = model.api === "openai-completions" && usesThinkTags(model);
        const stream = underlying(model, context, {
            ...options,
            signal: controller.signal,
            ...(escape
                ? {
                      onPayload: async (payload: unknown, payloadModel: Model<Api>) => {
                          const asked = await options?.onPayload?.(payload, payloadModel);

                          return (escapeChatPayload(asked ?? payload) ?? asked) as never;
                      },
                  }
                : {}),
        } as SimpleStreamOptions);

        return guardStream(
            model,
            stream,
            () => controller.abort(new Error("loop guard")),
            log,
            `${model.provider}/${model.id}`,
        );
    };
}
