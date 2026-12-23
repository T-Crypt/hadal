/**
 * Route requests for endpoint providers through the registry's per-model fair queue and cache affinity. Installed
 * inside the cache keeper like the llama-swap lane; models on every other provider pass straight through. A request
 * that cannot acquire an endpoint gets a terminal error event with the registry's actionable reason, and a lease is
 * released when the underlying stream settles. Full transparent re-routing between endpoints inside one pi-ai
 * provider is deferred: each endpoint is its own provider, and `EndpointRegistry.select`/`acquire` choose one.
 */
import {
    createAssistantMessageEventStream,
    type Api,
    type AssistantMessage,
    type AssistantMessageEventStream,
    type Model,
    type SimpleStreamOptions,
    type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { EndpointLease, EndpointRegistry } from "./registry.ts";

export type StreamSimpleModel = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
) => AssistantMessageEventStream;

function errorMessage(
    model: Model<Api>,
    timestamp: number,
    error: unknown,
    aborted: boolean,
): AssistantMessage {
    return {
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
        stopReason: aborted ? "aborted" : "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        timestamp,
    };
}

/** Wrap `streamSimple` so endpoint provider requests take a slot from the registry and record cache affinity. */
export function installEndpointLane(
    models: { streamSimple: StreamSimpleModel },
    registry: EndpointRegistry,
    options: {
        personOf?: (sessionId: string) => string | undefined | Promise<string | undefined>;
    } = {},
): void {
    const stream = models.streamSimple.bind(models);

    models.streamSimple = (model, context, streamOptions) => {
        if (registry.runtimeForProvider(model.provider) === undefined) {
            return stream(model, context, streamOptions);
        }

        const outer = createAssistantMessageEventStream();
        const startedAt = Date.now();

        void (async () => {
            let lease: EndpointLease | undefined;
            let terminal = false;

            try {
                const sessionId = streamOptions?.sessionId;
                const personId =
                    sessionId === undefined ? undefined : await options.personOf?.(sessionId);

                lease = await registry.acquire({
                    model: model.id,
                    ...(sessionId === undefined ? {} : { sessionId }),
                    ...(personId === undefined ? {} : { personId }),
                    ...(streamOptions?.signal === undefined
                        ? {}
                        : { signal: streamOptions.signal }),
                });

                const answer = stream(model, context, streamOptions);

                for await (const event of answer) {
                    if (event.type === "done" || event.type === "error") {
                        terminal = true;
                        await answer.result();
                        const current = lease;

                        if (current !== undefined) {
                            registry.noteRequest(current.endpoint, model.id, {
                                durationMs: Date.now() - startedAt,
                                ...(sessionId === undefined ? {} : { sessionId }),
                            });
                            current.release();
                            lease = undefined;
                        }
                    }

                    outer.push(event);
                }

                outer.end(await answer.result());
            } catch (error) {
                const aborted =
                    streamOptions?.signal?.aborted === true ||
                    (error as { name?: unknown } | null)?.name === "AbortError";

                if (!terminal) {
                    const message = errorMessage(model, startedAt, error, aborted);

                    outer.push({
                        type: "error",
                        reason: aborted ? "aborted" : "error",
                        error: message,
                    });
                    outer.end(message);
                } else {
                    outer.end();
                }
            } finally {
                lease?.release();
            }
        })();

        return outer;
    };
}
