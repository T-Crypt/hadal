/**
 * Lenient tool-call JSON: wraps HADAL's coding tools so a call whose arguments a model wrote slightly wrong - an
 * object or an array sent as a JSON string, one edit block where the list of them belongs - is repaired before the
 * harness validates it, instead of failing validation and burning a turn on a retry of the same shape. The read
 * tool is read-economy's to wrap, because the harness asks only the outermost wrapper to prepare the arguments
 * and that one repairs, caps the read, and maps what it cut in a single pass. A profile's `toolRepair: "strict"`
 * refuses a call whose arguments the repair would change, before it runs, while lenient (the default) repairs it.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
    defineExtension,
    GenerationTask,
    hook,
    ToolTask,
    wrapTool,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { repairToolArguments } from "../tool-repair.ts";
import type { HadalHost } from "../host.ts";

/** Tool schemas the repair reads; raw calls are kept only between the response and their tool task. */
const RAW_CALLS_MAX = 2000;

export default function createToolRepair(host: HadalHost) {
    const tools = CodingTools.tools ?? [];
    const schemas = new Map(tools.map((tool) => [tool.name, tool.parameters]));
    const rawCalls = new Map<string, unknown>();
    const key = (conversationId: unknown, callId: string) =>
        `${String(conversationId)}\u0000${callId}`;

    return defineExtension({
        name: "pocket-tool-repair",
        wraps: tools
            .filter((tool) => tool.name !== "read")
            .map((tool) =>
                wrapTool(tool, (each) => ({
                    ...each,
                    // The model's JSON in, its schema-checked arguments out: the harness still validates the repair.
                    prepareArguments: (args: unknown) =>
                        repairToolArguments(args, each.parameters) as never,
                })),
            ),
        hooks: [
            hook(GenerationTask, {
                afterResponse: (message: AssistantMessage, api) => {
                    for (const block of message.content) {
                        if (block.type !== "toolCall" || typeof block.id !== "string") {
                            continue;
                        }

                        rawCalls.set(key(api.conversationId, block.id), block.arguments);

                        if (rawCalls.size > RAW_CALLS_MAX) {
                            const oldest = rawCalls.keys().next().value as string | undefined;

                            if (oldest !== undefined) {
                                rawCalls.delete(oldest);
                            }
                        }
                    }
                },
            }),
            hook(ToolTask, {
                beforeTool: async (call, api) => {
                    const where = key(api.conversationId, call.id);
                    const raw = rawCalls.get(where);

                    rawCalls.delete(where);

                    if (raw === undefined) {
                        return undefined;
                    }

                    const schema = schemas.get(call.name);

                    if (schema === undefined) {
                        return undefined;
                    }

                    let repaired: unknown;

                    try {
                        repaired = repairToolArguments(raw, schema);
                    } catch {
                        repaired = raw;
                    }

                    // The repair returns its input unchanged when nothing needed mending.
                    if (repaired === raw) {
                        return undefined;
                    }

                    (host as Partial<HadalHost>).ledger?.recordRepair({
                        conversationId: Number(api.conversationId),
                        taskId: String(api.taskId),
                        callId: call.id,
                        tool: call.name,
                    });

                    const selected = await host.profileForConversation?.(api.conversationId);

                    if (selected?.profile.toolRepair !== "strict") {
                        return undefined;
                    }

                    return {
                        block: `its arguments needed repair, which the active profile ${selected.name} (strict tool repair) refuses; send valid JSON arguments`,
                    };
                },
            }),
        ],
    });
}
