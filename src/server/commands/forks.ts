/**
 * Forks and resends: branching a session from a reply, and sending one of its messages again, edited or on another model.
 */
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
    AgentChange,
    ConversationCreateOptions,
    ConversationId,
    Cursor,
    EntryId,
} from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { AuthorsDoc, ChatDoc, NotesDoc, PinsDoc, PlanDoc, SessionsDoc } from "../docs.ts";
import { ATTACHMENTS_HEADING, FROM_PREFIX, splitAttachments } from "../entry-format.ts";
import { HttpError, optionalText } from "../errors.ts";
import { type Resend, ResendTask, resendContent, resendRequest, userContent } from "../resend.ts";
import {
    type CommandsContext,
    MAX_TITLE,
    checkModel,
    context,
    entryIdOf,
    reportUnanswered,
} from "./shared.ts";
import { inPlace, type Place } from "./worktrees.ts";

export async function fork(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: { entryId?: unknown; worktree?: unknown },
): Promise<{ id: ConversationId }> {
    requireForkable(ctx, id, user);

    if (request.entryId === undefined) {
        return {
            id: await branchSession(ctx, id, user, {
                at: await latestReply(ctx, id),
                label: "fork",
                worktree: request.worktree === true,
            }),
        };
    }

    const entryId = entryIdOf(request.entryId);
    const entry = await ctx.app.transcripts.visibleEntry(id, entryId);

    if (entry === undefined) {
        throw new HttpError(404, "No such message");
    }

    // A fork goes on from one of HADAL's replies. One that called tools would leave the fork waiting for their results.
    const reply = entry.model?.[0];

    if (
        entry.kind !== "pi.assistant" ||
        (reply?.role === "assistant" && reply.stopReason === "toolUse")
    ) {
        throw new HttpError(400, "Fork from one of HADAL's finished replies.");
    }

    return {
        id: await branchSession(ctx, id, user, {
            at: entryId,
            label: "fork",
            worktree: request.worktree === true,
        }),
    };
}

/**
 * Send one of this session's messages again in a fork that ends just before it: edited (`text`), or as it was, maybe
 * to another model (`model`). The original stays as it is.
 */
export async function resend(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: { entryId?: unknown; text?: unknown; model?: unknown; worktree?: unknown },
): Promise<{ id: ConversationId }> {
    const app = ctx.app;

    requireForkable(ctx, id, user);
    const entryId = entryIdOf(request.entryId);
    const edited = optionalText(request.text, "text")?.trim();
    const asked = request.model as { provider?: unknown; modelId?: unknown } | undefined;

    checkModel(asked);

    const entry = await app.transcripts.visibleEntry(id, entryId);

    if (entry?.kind !== "pi.user") {
        throw new HttpError(404, "No such message to HADAL");
    }

    app.spend.check(user, id);
    const source = await app.agentState(id);
    const ref =
        asked === undefined
            ? source?.model
            : { provider: asked.provider as string, modelId: asked.modelId as string };
    const model = ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

    if (ref === undefined || model === undefined) {
        throw new HttpError(
            400,
            ref === undefined
                ? "Pick a model first."
                : `Unknown model ${ref.provider}/${ref.modelId}`,
        );
    }

    const original = userContent(entry.model?.[0]);
    // Who sent it comes first, then the heading, whole or (from before 0.14.0) without its blank line.
    const [written, files] = splitAttachments(original.text.replace(FROM_PREFIX, ""));
    // An edit that changes nothing is the same as sending the message again.
    const edit =
        edited !== undefined && edited !== written.trim()
            ? app.hidden.replace(edited, id)
            : undefined;

    if (edit === "" && files === undefined) {
        throw new HttpError(400, "Nothing to send");
    }

    // Sent again, edited or not, the message is from whoever sent it again, with the original's files attached: what
    // HADAL does next is on them.
    const body = edit ?? written.trim();
    const text = ctx.api.messageText(
        user,
        files === undefined ? body : `${body}${ATTACHMENTS_HEADING}${files}`,
    );
    const author =
        (await app.harness.snapshot(AuthorsDoc, id, context))?.entries[String(entryId)] ?? user.id;
    const images = model.input.includes("image") ? original.images : [];
    const resend: Resend = {
        text,
        by: user.id,
        ...(images.length === 0 ? {} : { images: { entry: entryId as unknown as EntryId } }),
    };

    const previous = (
        await (
            await app.conversation(id)
        ).entries({ maxEntryId: (entryId - 1) as unknown as EntryId }, 1, undefined, context)
    ).items[0];
    const agent: AgentChange = {
        model: ref,
        thinkingLevel: clampThinkingLevel(
            model,
            (source?.thinkingLevel ?? "off") as ModelThinkingLevel,
        ),
    };
    const label = edit !== undefined ? "edit" : asked !== undefined ? model.name : "retry";
    const forked = await branchSession(ctx, id, user, {
        at: previous?.id as unknown as number | undefined,
        label,
        agent,
        worktree: request.worktree === true,
        resend,
    });
    const submission = await (
        await app.conversation(forked)
    ).submit(
        {
            type: "input",
            content: resendContent(text, images),
            requestId: resendRequest(resend),
        },
        context,
    );
    const whose =
        author === user.id
            ? "a message"
            : `${app.config.userById(author)?.name ?? "someone"}’s message`;
    const line =
        edit !== undefined
            ? "edited a message and sent it again"
            : asked !== undefined
              ? `sent ${whose} again to ${model.name}`
              : `sent ${whose} again`;

    await app.collab.activity(forked, user, line, false);
    reportUnanswered(ctx.app, forked, submission.wait(context));

    return { id: forked };
}

/** A reply that called tools is not finished: a fork from it would wait for their results. */
async function latestReply(ctx: CommandsContext, id: ConversationId): Promise<number | undefined> {
    const conversation = await ctx.app.conversation(id);
    let cursor: Cursor | undefined;

    do {
        const page = await conversation.entries({}, 64, cursor, context);

        for (const entry of page.items) {
            const reply = entry.model?.[0];

            if (
                entry.kind === "pi.assistant" &&
                !(reply?.role === "assistant" && reply.stopReason === "toolUse")
            ) {
                return Number(entry.id);
            }
        }

        cursor = page.next;
    } while (cursor !== undefined);

    return undefined;
}

/** Forks are new sessions: who may start one may fork, from a session they can see. */
function requireForkable(ctx: CommandsContext, id: ConversationId, user: User): void {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);

    if (user.sessions !== undefined) {
        throw new HttpError(403, "You were invited to one session and cannot start new ones.");
    }

    if (app.sessionMeta(id) === undefined) {
        throw new HttpError(400, "Only sessions can be forked");
    }

    // The fork works in this session's folder: a remote one is the owner's to start sessions in.
    app.requireWorkspaceOwner(user, app.cwdOf(id));

    // A fork would carry Lantern's tools and none of Lantern: they act as Lantern's person, which a fork is not.
    if (app.sessionMeta(id)?.pip !== undefined) {
        throw new HttpError(400, "Lantern's conversation cannot be forked. Start fresh instead.");
    }
}

/**
 * Start a session from this one's history through entry `at`, or from none of it, named after this one with
 * `label`; in a git worktree of its own when asked.
 */
async function branchSession(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    branch: {
        at: number | undefined;
        label: string;
        agent?: AgentChange;
        worktree: boolean;
        resend?: Resend;
    },
): Promise<ConversationId> {
    const app = ctx.app;
    const meta = app.sessionMeta(id)!;
    const source = await app.agentState(id);
    const sourceTitle = meta.title ?? "New session";
    const title = `${sourceTitle} · ${branch.label}`.slice(0, MAX_TITLE);

    return inPlace(ctx, source?.cwd ?? meta.cwd, branch.worktree, title, (place) =>
        createFork(ctx, id, user, { ...branch, title, sourceTitle, place }),
    );
}

/**
 * Make the fork in `place`. It starts its own chat, with the pins of messages it inherited; both sessions get an
 * activity line about it. With `resend`, the fork comes with the task that sends that message.
 */
async function createFork(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    fork: {
        at: number | undefined;
        title: string;
        sourceTitle: string;
        agent?: AgentChange;
        place: Place;
        resend?: Resend;
    },
): Promise<ConversationId> {
    const app = ctx.app;
    const source = await app.agentState(id);
    const { at, title, place } = fork;
    const agent: AgentChange = {
        ...fork.agent,
        ...(place.worktree === undefined ? {} : { cwd: place.cwd }),
    };
    const now = Date.now();
    // A new session rather than a fork gets plan mode and the notes by hand.
    const plan = at === undefined ? await app.harness.snapshot(PlanDoc, id, context) : undefined;
    const notes = at === undefined ? await app.harness.snapshot(NotesDoc, id, context) : undefined;

    const init: ConversationCreateOptions["init"] = async (tx, forked) => {
        const sessions = await tx.doc(SessionsDoc);

        sessions.items[String(forked)] = {
            cwd: place.cwd,
            title,
            createdAt: now,
            updatedAt: now,
            createdBy: user.id,
            forkedFrom: { id: Number(id), ...(at === undefined ? {} : { entryId: at }) },
            ...(place.worktree === undefined ? {} : { worktree: place.worktree }),
        };

        if (fork.resend !== undefined) {
            await tx.createTask(ResendTask, fork.resend, {
                ownership: { kind: "conversation" },
                background: true,
                conversationId: forked,
            });
        }

        if (at === undefined) {
            if (plan !== undefined) {
                Object.assign(await tx.doc(PlanDoc, forked), structuredClone(plan));
            }

            if (notes !== undefined) {
                Object.assign(await tx.doc(NotesDoc, forked), structuredClone(notes));
            }

            return;
        }

        // A fork copies its parent's documents. The chat is the parent's conversation, not this one's.
        const chat = await tx.doc(ChatDoc, forked);

        chat.messages.splice(0);
        const pins = await tx.doc(PinsDoc, forked);

        for (let index = pins.items.length - 1; index >= 0; index--) {
            const pin = pins.items[index]!;

            if (pin.entryId === undefined || pin.entryId > at) {
                pins.items.splice(index, 1);
            }
        }

        // Authors of the parent's later messages did not take part here.
        const authors = await tx.doc(AuthorsDoc, forked);

        for (const entryId of Object.keys(authors.entries)) {
            if (Number(entryId) > at) {
                delete authors.entries[entryId];
            }
        }
    };

    const ownership = { kind: "ownerless" } as const;
    const forked =
        at === undefined
            ? // Before the first message there is nothing to fork: a new session that runs like this one.
              await app.harness.createConversation(
                  {
                      ownership,
                      agent: {
                          ...(source?.model === undefined ? {} : { model: source.model }),
                          ...(source?.thinkingLevel === undefined
                              ? {}
                              : { thinkingLevel: source.thinkingLevel }),
                          ...(source?.instructions === undefined
                              ? {}
                              : { instructions: source.instructions }),
                          cwd: place.cwd,
                          ...agent,
                      },
                      init,
                  },
                  context,
              )
            : await (
                  await app.conversation(id)
              ).fork(at as unknown as EntryId, { ownership, agent, init }, context);
    const where =
        place.worktree === undefined
            ? ""
            : ` into a worktree on ${place.worktree.branch}${place.skipped.length === 0 ? "" : ` (${place.skipped.length} big new files were not copied)`}`;

    await app.collab.activity(
        forked.id,
        user,
        `forked this from “${fork.sourceTitle}”${where}`,
        false,
    );
    await app.collab.activity(id, user, `forked “${title}” from this session${where}`, false);

    return forked.id;
}
