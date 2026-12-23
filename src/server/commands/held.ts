/**
 * Stop and held messages: holding the queue on Stop, sending, dropping, or editing held messages, and retrying a limit.
 */
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import {
    InboxDoc,
    type ConversationId,
    type InputEntry,
    type SubmissionId,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { HeldDoc, type HeldMessage, SubagentsDoc } from "../docs.ts";
import { FROM_PREFIX, splitAttachments } from "../entry-format.ts";
import { describe, HttpError } from "../errors.ts";
import { requestPerson } from "../requests.ts";
import { userContent } from "../resend.ts";
import { type Attachment, type CommandsContext, attachedFile, context } from "./shared.ts";

/**
 * Send the request of a run that waits for a provider's limit now, rather than at its time (`limit-gate.ts`): of
 * this conversation, or of its subagents. The request goes whether or not the limit has cleared: the provider
 * rejects it at no cost, or answers. Who may see and steer the session may. False: nothing there waits.
 */
export async function retryLimit(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
): Promise<boolean> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);

    let sent = app.limits.retryNow(Number(id));

    for (const wait of app.limits.waits()) {
        if (app.rootOf(wait.conversationId as unknown as ConversationId) === id) {
            sent = app.limits.retryNow(wait.conversationId) || sent;
        }
    }

    if (sent) {
        await app.collab.activity(id, user, "tried again without waiting for the limit");
    }

    return sent;
}

/** Stop the run. Anyone who can steer may, even while someone else drives: stopping is the safe direction. */
export async function abort(ctx: CommandsContext, id: ConversationId, user: User): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    const conversation = await app.conversation(id);
    const busy = app.isBusy(id);
    // People's waiting messages are held, before the stop can withdraw them: they wait until someone sends them. Lantern's
    // panel has no place to show them, so a Stop there withdraws them, as before.
    const held = app.pip.ownerOf(id) === undefined ? await hold(ctx, id) : 0;

    // Subagents' reports go: a person meant the work stopped.
    await discardReports(ctx, id);
    void conversation
        .abort(context)
        .catch((error: unknown) => app.notice("error", `Abort failed: ${describe(error)}`, id));

    if (busy || held > 0) {
        await app.collab.activity(
            id,
            user,
            held === 0
                ? "stopped the run"
                : `stopped the run; ${held} queued ${held === 1 ? "message waits" : "messages wait"} to be sent`,
        );
    }
}

/**
 * Take the queue's messages out of it into `HeldDoc`, in one commit, so the stop that follows cannot withdraw them.
 * Writes stay queued, and a batch of subagents' reports goes back to its courier. How many were held.
 */
async function hold(ctx: CommandsContext, id: ConversationId): Promise<number> {
    const app = ctx.app;
    // Request ids of the queued messages, from Pi Durable's records: a commit cannot read a submission by its id.
    const requests = new Map<number, string | undefined>();

    for (let attempt = 0; ; attempt++) {
        const queued = (await app.harness.snapshot(InboxDoc, id, context))?.items ?? [];

        for (const item of queued) {
            if (item.mode !== "write" && !requests.has(Number(item.id))) {
                const record = await (
                    await app.harness.submission(item.id, context)
                )?.status(context);

                requests.set(Number(item.id), record?.requestId);
            }
        }

        const held = await app.harness.commit(async (tx) => {
            const items = (await tx.doc(InboxDoc, id)).items;
            // Every table read comes before the commit's first table write.
            const subagents = await tx.doc(SubagentsDoc, id);
            const batch =
                subagents.sending === undefined
                    ? undefined
                    : await tx.submissionByRequest(id, subagents.sending.request);
            const now = app.now();
            const taken = new Set<SubmissionId>();
            const adding: HeldMessage[] = [];

            for (const item of items) {
                if (item.mode === "write" || item.id === batch?.id) {
                    continue;
                }

                if (!requests.has(Number(item.id))) {
                    // Queued since the requests were read. Stop must not fail: after a few tries, it goes.
                    if (attempt < 3) {
                        return "again";
                    }

                    continue;
                }

                const first = requests.get(Number(item.id));
                const person = requestPerson(first);

                taken.add(item.id);
                adding.push({
                    key: String(item.id),
                    content: copyJson(item.content) as JsonValue,
                    mode: item.mode,
                    // The person is in the request id: the new one keeps it, for who wrote it and whose work it is.
                    requestId:
                        first === undefined
                            ? `held-${String(item.id)}`
                            : `${first.replace(/(~\d+)+$/, "")}~${String(item.id)}`,
                    ...(item.entry === undefined
                        ? {}
                        : { entry: copyJson(item.entry) as JsonValue }),
                    ...(person?.wrote === true ? { by: person.userId } : {}),
                    heldAt: now,
                });
            }

            if (taken.size === 0) {
                return 0;
            }

            for (let at = items.length - 1; at >= 0; at--) {
                if (taken.has(items[at]!.id)) {
                    items.splice(at, 1);
                }
            }

            for (const item of taken) {
                tx.settleSubmission(item, { status: "unanswered", reason: "aborted" });
            }

            (await tx.doc(HeldDoc, id)).items.push(...adding);

            return taken.size;
        }, context);

        if (held !== "again") {
            return held;
        }
    }
}

/**
 * Send the messages a Stop held, in their order, each as it was queued: they go to HADAL as the people who wrote them.
 * Sending them is sending to HADAL: it takes the wheel and the spend limit, as a message does. Each keeps its request
 * id, so a retry after a failure sends none twice.
 */
export async function sendHeld(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
): Promise<number> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    await app.requireDriver(id, user);

    if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
        throw new HttpError(409, "Lantern is turned off in Extensions.");
    }

    app.spend.check(user, id);
    const conversation = await app.conversation(id);
    const held = (await app.harness.snapshot(HeldDoc, id, context))?.items ?? [];

    for (const item of held) {
        await conversation.submit(
            {
                type: "input",
                content: item.content as unknown as UserInput,
                whenBusy: item.mode,
                requestId: item.requestId,
                ...(item.entry === undefined ? {} : { entry: item.entry as unknown as InputEntry }),
            },
            context,
        );
    }

    const sent = new Set(held.map((item) => item.key));

    await app.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldDoc, id);

        doc.items = doc.items.filter((item) => !sent.has(item.key));
    }, context);

    if (held.length > 0) {
        await app.collab.activity(
            id,
            user,
            `sent the ${held.length === 1 ? "held message" : `${held.length} held messages`}`,
        );
    }

    return held.length;
}

/** Take a held message away for good. Anyone may their own; someone else's needs the right to drive, as in the queue. */
export async function dropHeld(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    key: string,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    const item = await heldItem(ctx, id, key);

    if (item.by !== user.id) {
        await app.requireDriver(id, user);
    }

    await unhold(ctx, id, key);

    if (item.by !== undefined && item.by !== user.id) {
        const author = app.config.userById(item.by)?.name ?? "someone";

        await app.collab.activity(id, user, `withdrew ${author}’s held message`);
    }
}

/** Take one's own held message back into the message box, as Edit does for a queued one. */
export async function editHeld(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    key: string,
): Promise<{ text: string; attachments: Attachment[] }> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    const item = await heldItem(ctx, id, key);

    if (item.by !== user.id) {
        throw new HttpError(403, "Only its sender can edit a held message.");
    }

    await unhold(ctx, id, key);
    const [written, files] = splitAttachments(
        userContent({ content: item.content as unknown as UserInput }).text.replace(
            FROM_PREFIX,
            "",
        ),
    );
    const uploads = app.workspace.uploadDirectory(id);

    return {
        text: written,
        attachments: (files ?? "").split("\n").flatMap((line) => attachedFile(line, uploads)),
    };
}

async function heldItem(
    ctx: CommandsContext,
    id: ConversationId,
    key: string,
): Promise<HeldMessage> {
    const item = (await ctx.app.harness.snapshot(HeldDoc, id, context))?.items.find(
        (each) => each.key === key,
    );

    if (item === undefined) {
        throw new HttpError(409, "That message is no longer held.");
    }

    return item;
}

async function unhold(ctx: CommandsContext, id: ConversationId, key: string): Promise<void> {
    const gone = await ctx.app.harness.commit(async (tx) => {
        const doc = await tx.doc(HeldDoc, id);
        const before = doc.items.length;

        doc.items = doc.items.filter((item) => item.key !== key);

        return doc.items.length < before;
    }, context);

    if (!gone) {
        throw new HttpError(409, "That message is no longer held.");
    }
}

/**
 * Mark the batch of subagents' reports in `id`'s queue (or, given `submissionId`, only if that is it) as a person's
 * to withdraw: the courier then lets it go instead of sending it again, as it does with one a spend limit's stop
 * withdrew.
 */
export async function discardReports(
    ctx: CommandsContext,
    id: ConversationId,
    submissionId?: number,
): Promise<void> {
    await ctx.app.harness.commit(async (tx) => {
        const state = await tx.doc(SubagentsDoc, id);
        const sending = state.sending;

        if (sending === undefined || sending.discarded === true) {
            return;
        }

        if (submissionId !== undefined) {
            const record = await tx.submissionByRequest(id, sending.request);

            if (record === undefined || Number(record.id) !== submissionId) {
                return;
            }
        }

        state.sending = { ...sending, discarded: true };
    }, context);
}
