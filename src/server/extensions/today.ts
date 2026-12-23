/**
 * Today: the date, how to weigh what the model remembers against it, and the time on each message. The date is the
 * one part of the system prompt that changes on its own, so it has its own extension, installed last, behind every
 * stable section. A provider caches the prompt byte for byte from its start; with the day behind everything, the
 * once-a-day flip re-prefills that one short section, not the pack. Sessions take the `today` section; Lantern takes
 * `pip_today`. The other renders nothing in a conversation that is not its own. Both are in the server's time zone,
 * which they name. The time on each message comes from its own timestamp (`sent-at.ts`), so it is the same on every
 * request.
 */
import { defineExtension, GenerationTask, hook, section } from "@earendil-works/pi-durable";
import type { PocketHost } from "../host.ts";
import { stampMessages, todayText } from "../sent-at.ts";

/** The profile's optional append-only tail note, after the date in the last section so nothing earlier moves. */
function withProfileTail(
    host: PocketHost,
    input: { agent: { model?: { provider: string; modelId: string } } },
): string {
    const text = todayText(Date.now());
    const ref = input.agent.model;

    if (ref === undefined || typeof host.profileFor !== "function") {
        return text;
    }

    const tail = host.profileFor(`${ref.provider}/${ref.modelId}`).profile.promptTail;

    return tail.mode === "append-only" && tail.note !== null && tail.note !== ""
        ? `${text}\n\n${tail.note}`
        : text;
}

export default function createToday(host: PocketHost) {
    return defineExtension({
        name: "pocket-today",
        sections: [
            // The profile's optional tail note is last within the last section, after the date: a profile change
            // never moves an earlier byte of the prompt, and the default profile leaves the prompt unchanged.
            section("today", (input) =>
                host.pip.ownerOf(input.conversationId) === undefined
                    ? withProfileTail(host, input)
                    : undefined,
            ),
            section("pip_today", (input) =>
                host.pip.ownerOf(input.conversationId) === undefined
                    ? undefined
                    : withProfileTail(host, input),
            ),
        ],
        hooks: [
            hook(GenerationTask, {
                beforeRequest: (request) => ({ messages: stampMessages(request.messages) }),
            }),
        ],
    });
}
