/**
 * Subagent failures: following a person's message to a failed subagent, and marking a failure as dealt with.
 */
import type { Context } from "@earendil-works/chord/context";
import {
    LiveDoc,
    defineTask,
    type ConversationId,
    type SettledSubmissionRecord,
    type Task,
    type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { STOPPED, SubagentsDoc, type SubagentRecord } from "../docs.ts";
import { describe, HttpError } from "../errors.ts";
import { snippet } from "../projection.ts";
import { whyUnanswered } from "../subagent-runs.ts";
import { type CommandsContext, type Followed, context } from "./shared.ts";

/**
 * What a subagent's name drops where it is quoted, to keep its letters, marks, and digits, in every script ("हिन्दी",
 * "サーバー"), its spaces, and ". _ -": no mark of its own then closes the quotes. Every quote mark goes, and every other
 * sign or symbol ("″", "´"); every control, those that turn the text around, hide, or end its isolate too; and the
 * modifier letters that are quote marks or apostrophes in form ("ʺ", "ʼ", "ˮ", the Greek "ʹ", NKo's "ߴ", the saltillo
 * "ꞌ").
 */
const UNQUOTED = /[^\p{L}\p{M}\p{N}\s._-]|[\u02B0-\u02FF\u0374\u07F4\u07F5\uA78B\uA78C]/gu;

/** A mark with no letter or digit under it (first, or after a space), which would sit on the quote beside it. */
const UNBORNE = /(?<![\p{L}\p{M}\p{N}])\p{M}+/gu;

/**
 * A person's activity line when they dealt with a subagent's failure, in its parent session: HADAL named it, so quoted, and
 * isolated (U+2068 … U+2069), so a name that ends in right-to-left letters keeps the closing quote and what follows (the
 * line's clock) after it. It cannot end the isolate itself: such controls are among what it drops.
 */
export const dealtWith = (name: string): string => {
    const shown = snippet(name.replace(UNQUOTED, "").replace(UNBORNE, ""), 60);

    return `dealt with the failure of subagent “\u2068${shown}\u2069”`;
};

/** What dismissing a subagent's failure came to: `newer` when it failed again since the failure seen. */
export type Dismissal = { dismissed: boolean; newer?: true };

/**
 * What a person's run of subagent `id` came to, on its record in its parent's `doc`, kept as its reports keep what HADAL's
 * work came to: answered, it is done and needs nobody; unanswered, it failed again (or was stopped), which is its
 * failure now, and needs someone even if the one before was dismissed. Not while its record holds a failure newer than
 * `failure`, the one they wrote to: nobody saw that one. The subagent's name when this cleared its failure.
 */
function settle(
    doc: { agents: Record<string, SubagentRecord> },
    id: ConversationId,
    failure: number,
    result: { status: string; reason?: string; detail?: unknown },
): string | undefined {
    const name = Object.keys(doc.agents).find((each) => doc.agents[each]!.conversationId === id);
    const record = name === undefined ? undefined : doc.agents[name]!;

    if (record === undefined || (record.failed === true && (record.answeredAt ?? 0) !== failure)) {
        return undefined;
    }

    const cleared = record.failed === true && result.status !== "unanswered" ? name : undefined;

    record.answeredAt = Date.now();
    record.failed = result.status === "unanswered";

    if (result.status === "unanswered") {
        record.error = whyUnanswered(result.reason ?? "", result.detail);
    } else {
        delete record.error;
    }

    return cleared;
}

/**
 * What a person's message (`requestId`) to subagent `id` came to; undefined when it is not there, or is left in the
 * subagent's queue with no run to take it. Pi Durable leaves a failed run's queue alone, so a message sent while a run
 * went on, which then failed, waits for the next one someone sends, if anyone does: its follow ends then, and the
 * message stays where it is. Its known request id gives back the message sent, as it is now: nothing is sent again.
 */
async function followed(
    runtime: TaskRuntime<Followed, { phase: "wait" }, null, object>,
    id: ConversationId,
    requestId: string,
    context: Context,
): Promise<SettledSubmissionRecord | undefined> {
    // Where it is: gone, left (queued with no run), or sent. One commit reads both, and writes nothing.
    const where = async () => {
        let found = "gone" as "gone" | "left" | "sent";

        await runtime.commit(async (tx) => {
            const record = await tx.submissionByRequest(id, requestId);

            if (record !== undefined) {
                found =
                    record.status === "queued" && (await tx.doc(LiveDoc, id)).run === undefined
                        ? "left"
                        : "sent";
            }
        }, context);

        return found;
    };

    if ((await where()) !== "sent") {
        return undefined;
    }

    const submission = await (
        await runtime.conversation(id, context)
    )?.submit({ type: "input", content: "", requestId }, context);
    const watch = await runtime.watchDoc(LiveDoc, id, context);
    let leave!: () => void;
    const left = new Promise<undefined>((resolve) => {
        leave = () => resolve(undefined);
    });
    // The look under way, if any: one the watch started may still be going when it stops.
    let looking: Promise<void> = Promise.resolve();

    // Each time the subagent has no run, a look at whether this message is left behind. A failed one is reported.
    const look = (live: { run?: unknown } | null) => {
        if (live !== null && live.run === undefined) {
            looking = where().then(
                (found) => (found === "left" ? leave() : undefined),
                (error: unknown) => runtime.report(error),
            );
        }

        return looking;
    };

    if (submission === undefined) {
        await watch?.stop();

        return undefined;
    }

    try {
        if (watch !== undefined) {
            // A listener is never called inline, so the value it started on is this one's to look at.
            await look(watch.value);
            watch.start((call) => (call.kind === "value" ? look(call.value) : looking));
        }

        return await Promise.race([submission.wait(context), left]);
    } finally {
        // On every way out, so no watch outlives the phase, nor a look its commit.
        await watch?.stop();
        await looking;
    }
}

/** A person's message to a failed subagent, followed to its end in its parent's task (`followTask`). */
export function createFollowTask(app: PocketApp): Task<Followed, { phase: "wait" }, null, object> {
    return defineTask<Followed, { phase: "wait" }, null>({
        name: "pocket.follow-failure",
        version: 1,
        initial: () => ({ phase: "wait" }),
        phases: {
            wait: async (task, runtime, context) => {
                const { subagent, requestId, failure, by } = task.input;
                const id = subagent as unknown as ConversationId;
                const settled = await followed(runtime, id, requestId, context);
                let cleared: string | undefined;

                await runtime.commit(async (tx) => {
                    if (settled !== undefined) {
                        cleared = settle(
                            await tx.doc(SubagentsDoc, runtime.conversationId),
                            id,
                            failure,
                            settled,
                        );
                    }

                    return {
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                    };
                }, context);

                const user = app.config.userById(by);

                if (cleared !== undefined && user !== undefined) {
                    await app.collab.activity(runtime.conversationId, user, dealtWith(cleared));
                }
            },
        },
        abort: (_task, runtime, context) =>
            runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
    });
}

/** When a subagent (`id`, its conversation) failed, if it is failed now (not stopped); undefined otherwise. */
export async function failureOf(
    ctx: CommandsContext,
    id: ConversationId,
): Promise<number | undefined> {
    const parent = ctx.app.parentOf(id);

    if (parent === undefined) {
        return undefined;
    }

    const agents = (await ctx.app.harness.snapshot(SubagentsDoc, parent, context))?.agents;
    const record = Object.values(agents ?? {}).find((each) => each.conversationId === id);

    return record?.failed === true && record.error !== STOPPED
        ? (record.answeredAt ?? 0)
        : undefined;
}

/**
 * Follow a person's message (`requestId`) to failed subagent `id` to its end, in a task of its parent's (`followTask`).
 * The message went: a failure to start following it is logged, not answered.
 */
export async function followFailure(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    failure: number,
    requestId: string,
): Promise<void> {
    const app = ctx.app;
    const parent = app.parentOf(id);

    if (parent === undefined) {
        return;
    }

    try {
        await app.harness.commit(async (tx) => {
            await tx.createTask(
                ctx.followTask,
                { subagent: Number(id), requestId, failure, by: user.id },
                {
                    ownership: { kind: "conversation" },
                    background: true,
                    conversationId: parent,
                },
            );
        }, context);
    } catch (error) {
        app.log(`not following a message to ${String(id)}: ${describe(error)}`);
    }
}

/**
 * A person dealt with a failed subagent (`id`, its conversation): seen or dismissed, it needs nobody now, on the
 * board, the rail, or the session list, until it fails again. `at` is the failure they saw (its `answeredAt`): a
 * newer one still needs them, and `newer` says so. Not dismissed either when it has no failure, or someone dealt
 * with it already.
 */
export async function dismissSubagent(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    at: unknown,
): Promise<Dismissal> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);

    if (typeof at !== "number" || !Number.isFinite(at)) {
        throw new HttpError(400, "at must be the time of the failure seen");
    }

    if (app.parentOf(id) === undefined) {
        throw new HttpError(404, "Not a subagent");
    }

    return dismissFailure(ctx, id, user, at);
}

/**
 * Mark a subagent's failure, the one at `at`, dealt with by `user`, as the parent's activity says: as
 * `dismissSubagent` answers.
 */
async function dismissFailure(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    at: number,
): Promise<Dismissal> {
    const parent = ctx.app.parentOf(id);
    let name: string | undefined;

    if (parent === undefined) {
        return { dismissed: false };
    }

    const answer = await ctx.app.harness.commit(async (tx): Promise<Dismissal> => {
        const agents = (await tx.doc(SubagentsDoc, parent)).agents;

        name = Object.keys(agents).find((each) => agents[each]!.conversationId === id);
        const record = name === undefined ? undefined : agents[name]!;
        // Its failure is known by when it failed; a failure from before that was recorded has none.
        const failure = record?.answeredAt ?? 0;

        if (
            record === undefined ||
            record.failed !== true ||
            record.error === STOPPED ||
            record.dealtAt === failure
        ) {
            return { dismissed: false };
        }

        if (at !== failure) {
            return { dismissed: false, newer: true };
        }

        record.dealtAt = failure;

        return { dismissed: true };
    }, context);

    if (answer.dismissed && name !== undefined) {
        await ctx.app.collab.activity(parent, user, dealtWith(name));
    }

    return answer;
}
