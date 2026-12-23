/**
 * The queue and Interrupts: moving, editing, and taking back queued messages, and the durable Interrupt task.
 */
import type { Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
import {
    InboxDoc,
    LiveDoc,
    type ConversationId,
    type InputEntry,
    type SubmissionId,
    type Task,
    type TaskId,
    type UserInput,
} from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { InterruptsDoc, SubagentsDoc } from "../docs.ts";
import { FROM_PREFIX, splitAttachments } from "../entry-format.ts";
import { HttpError } from "../errors.ts";
import { ownRequest } from "../requests.ts";
import { type Interrupt, type Requeue, interruptTask, userContent } from "../resend.ts";
import { type Attachment, type CommandsContext, attachedFile, context } from "./shared.ts";
import { discardReports } from "./held.ts";

/** An Interrupt (`submit`, `moveQueued`): it stops the run it was made for, by that run's id. */
export function createInterruptTask(
    app: PocketApp,
): Task<Interrupt, { phase: "send" }, null, object> {
    return interruptTask(async (run, context) => {
        const harness = app.harness;
        const task = run as unknown as TaskId;
        const record = await harness.getTask(task, context);

        if (record === undefined || record.state.status === "terminal") {
            return;
        }

        await harness.abortTask(task, context);
        await harness.waitForTask(task, context);
    });
}

/** Take back a queued message. Anyone may take back their own; someone else's needs the right to drive. */
export async function withdraw(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    submissionId: number,
): Promise<string> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    const by = await app.attribution.submitter(submissionId);

    if (by !== user.id) {
        await app.requireDriver(id, user);
    }

    await discardReports(ctx, id, submissionId);
    const result = await app.harness.abortSubmission(
        submissionId as unknown as SubmissionId,
        context,
        id,
    );

    if (by !== undefined && by !== user.id) {
        const author = app.config.userById(by)?.name ?? "someone";

        await app.collab.activity(id, user, `withdrew ${author}’s queued message`);
    }

    return result;
}

export async function editQueued(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    submissionId: number,
): Promise<{ text: string; attachments: Attachment[] }> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);

    if (!Number.isInteger(submissionId) || submissionId <= 0) {
        throw new HttpError(400, "Say which queued message to edit.");
    }

    if ((await app.attribution.submitter(submissionId)) !== user.id) {
        throw new HttpError(403, "Only its sender can edit a queued message.");
    }

    const item = (await app.harness.snapshot(InboxDoc, id, context))?.items.find(
        (entry) => Number(entry.id) === submissionId,
    );
    const result =
        item === undefined || item.mode === "write"
            ? "not_found"
            : await app.harness.abortSubmission(
                  submissionId as unknown as SubmissionId,
                  context,
                  id,
              );

    if (item === undefined || item.mode === "write" || result !== "aborted") {
        throw new HttpError(409, "That message has already gone to HADAL.");
    }

    // A `/skill:` or prompt template message comes back as it was sent: expanded.
    const [written, files] = splitAttachments(
        userContent({ content: item.content }).text.replace(FROM_PREFIX, ""),
    );
    const uploads = app.workspace.uploadDirectory(id);

    return {
        text: written,
        attachments: (files ?? "").split("\n").flatMap((line) => attachedFile(line, uploads)),
    };
}

/**
 * Move a queued message to Steer or Queue, or send it now as an Interrupt. Only its sender may, as with taking it
 * back (`withdraw`): who else may move someone's message is left to the maintainers. Interrupt stops the run like
 * the composer's Interrupt, but only this message goes now: the others in the queue, from everyone, stay queued
 * in their order, with their senders and modes (Stop withdraws them; the stop here would, so the task queues them
 * again). Subagents' reports it withdraws wait again for the courier. The message leaves the queue, and the others
 * are noted in the task, in one commit.
 */
export async function moveQueued(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    submissionId: number,
    mode: string,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);

    if (!Number.isInteger(submissionId) || submissionId <= 0) {
        throw new HttpError(400, "Say which queued message to move.");
    }

    if (mode !== "steer" && mode !== "followUp" && mode !== "interrupt") {
        throw new HttpError(400, "Move a message to steer, followUp, or interrupt.");
    }

    // Its sender moves it, as with taking it back: after a restart this process may not know the sender yet.
    if ((await app.attribution.submitter(submissionId)) !== user.id) {
        throw new HttpError(403, "Only its sender can move a queued message.");
    }

    // To the queue, it only waits longer. To Steer or Interrupt, it acts on the run now: that is the driver's turn,
    // as sending is.
    if (mode !== "followUp") {
        await app.requireDriver(id, user);
    }

    if (mode !== "interrupt") {
        const moved = await app.harness.commit(async (tx) => {
            const item = (await tx.doc(InboxDoc, id)).items.find(
                (entry) => Number(entry.id) === submissionId,
            );

            if (item === undefined || item.mode === "write") {
                return false;
            }

            item.mode = mode;

            return true;
        }, context);

        if (!moved) {
            throw new HttpError(409, "That message has already gone to HADAL.");
        }

        return;
    }

    await interrupt(ctx, id, {
        submissionId,
        requestId: ownRequest(user.id, `interrupt-${submissionId}`),
    });
    await app.collab.activity(id, user, "interrupted the run");
}

/** Store an Interrupt and every waiting input together, before stopping only the run seen in this commit. */
export async function interrupt(
    ctx: CommandsContext,
    id: ConversationId,
    input: { requestId: string } & ({ content: UserInput } | { submissionId: number }),
    admissionContext: Context = context,
): Promise<{ submissionId: SubmissionId } | { task: TaskId; started: boolean }> {
    const app = ctx.app;
    const conversation = await app.conversation(id);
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

        const admitted = await app.harness.commit(async (tx) => {
            const known = await tx.submissionByRequest(id, input.requestId);
            const interrupts = await tx.doc(InterruptsDoc, id);
            const pending = interrupts.pending[input.requestId];

            // The task is the receipt until the actual submission exists. Two concurrent POSTs, and a retry after
            // a restart between stop and send, find that same handoff rather than stopping a newer run.
            if (known !== undefined) {
                return { submissionId: known.id };
            }

            if (pending !== undefined) {
                return { task: pending as unknown as TaskId, started: false };
            }

            const items = (await tx.doc(InboxDoc, id)).items;
            const item =
                "submissionId" in input
                    ? items.find((entry) => Number(entry.id) === input.submissionId)
                    : undefined;

            if (item?.mode === "write" || ("submissionId" in input && item === undefined)) {
                throw new HttpError(409, "That message has already gone to HADAL.");
            }

            // Every table read comes before the commit's first table write.
            const subagents = await tx.doc(SubagentsDoc, id);
            const batch =
                subagents.sending === undefined
                    ? undefined
                    : await tx.submissionByRequest(id, subagents.sending.request);
            const live = await tx.doc(LiveDoc, id);

            if (live.run === undefined && "content" in input) {
                return {
                    submissionId: await conversation.admit(tx, {
                        type: "input",
                        content: input.content,
                        requestId: input.requestId,
                    }),
                };
            }

            const others: Requeue[] = [];
            const stay = new Set<SubmissionId>();

            for (const other of items) {
                // Writes stay in the queue by themselves; the reports go back to their courier when withdrawn.
                if (other.id === item?.id || other.mode === "write" || other.id === batch?.id) {
                    continue;
                }

                if (!requests.has(Number(other.id))) {
                    // Queued since the requests were read.
                    if (attempt >= 3) {
                        throw new HttpError(409, "The queue is changing; try again.");
                    }

                    return "again";
                }

                const first = requests.get(Number(other.id));

                stay.add(other.id);
                others.push({
                    content: copyJson(other.content) as UserInput,
                    mode: other.mode,
                    // The person is in the request id: the new one keeps it, for who wrote it and whose work it is.
                    requestId:
                        first === undefined
                            ? `interrupt-${input.requestId}-${others.length}`
                            : `${first.replace(/(~\d+)+$/, "")}~${other.id}`,
                    ...(other.entry === undefined
                        ? {}
                        : { entry: copyJson(other.entry) as InputEntry }),
                });
            }

            const content =
                "content" in input ? input.content : (copyJson(item!.content) as UserInput);
            const run = live.run === undefined ? undefined : Number(live.run.taskId);

            // Taken out of the queue here, so the stop's withdrawal cannot reach them: the task puts them back.
            for (let at = items.length - 1; at >= 0; at--) {
                const queued = items[at]!.id;

                if (queued === item?.id || stay.has(queued)) {
                    items.splice(at, 1);
                }
            }

            if (item !== undefined) {
                tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
            }

            for (const taken of stay) {
                tx.settleSubmission(taken, {
                    status: "unanswered",
                    reason: "aborted",
                });
            }

            const task = await tx.createTask(
                ctx.interruptTask,
                {
                    content,
                    requestId: input.requestId,
                    ...(item?.entry === undefined
                        ? {}
                        : { entry: copyJson(item.entry) as InputEntry }),
                    ...(run === undefined ? {} : { run }),
                    others,
                },
                { ownership: { kind: "conversation" }, background: true, conversationId: id },
            );

            interrupts.pending[input.requestId] = Number(task);

            return { task, started: true };
        }, admissionContext);

        if (admitted !== "again") {
            return admitted;
        }
    }
}
