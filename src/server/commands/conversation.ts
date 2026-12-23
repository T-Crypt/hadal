/**
 * A conversation's model, thinking level, and folder; its reset, instructions, and compaction.
 */
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { AgentDoc, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { RouterDoc, SessionsDoc } from "../docs.ts";
import { describe, HttpError, optionalText } from "../errors.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../models.ts";
import { homePath } from "../paths.ts";
import { type CommandsContext, checkModel, context } from "./shared.ts";

/** Longest handoff note for a new context, and longest instructions for HADAL. */
const MAX_HANDOFF = 20_000;
const MAX_INSTRUCTIONS = 8000;

export async function configure(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: {
        model?: { provider: string; modelId: string };
        thinkingLevel?: string;
        cwd?: string;
        pipPanel?: boolean;
    },
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (request.pipPanel === true && app.pip.ownerOf(id) !== user.id) {
        throw new HttpError(403, "Only your own Lantern can use this control.");
    }

    const asked = request.model as { provider?: unknown; modelId?: unknown } | undefined;

    checkModel(asked);

    if (
        optionalText(request.thinkingLevel, "thinkingLevel") !== undefined &&
        !isThinkingLevel(request.thinkingLevel)
    ) {
        throw new HttpError(400, `thinkingLevel must be one of ${THINKING_LEVELS.join(", ")}`);
    }

    optionalText(request.cwd, "cwd");

    // Someone invited to one session sees files in its folder only: moving it would move what they see.
    if (request.cwd !== undefined && user.sessions !== undefined) {
        throw new HttpError(
            403,
            "You were invited to one session and cannot move it to another folder.",
        );
    }

    if (request.cwd !== undefined) {
        app.requireWorkspaceOwner(user, request.cwd);
    }

    const conversation = await app.conversation(id);
    const current = await app.agentState(id);
    const ref = request.model ?? current?.model;
    const model = ref === undefined ? undefined : app.models.getModel(ref.provider, ref.modelId);

    if (request.model !== undefined && model === undefined) {
        throw new HttpError(
            400,
            `Unknown model ${request.model.provider}/${request.model.modelId}`,
        );
    }

    // A session in a locked folder keeps to its lock's policy (`folder-lock.ts`): said here, not at its next request.
    if (request.model !== undefined && model !== undefined) {
        const problem = await app.lockModelProblem(id, {
            provider: model.provider,
            modelId: model.id,
        });

        if (problem !== undefined) {
            throw new HttpError(409, problem);
        }
    }

    const wanted = (request.thinkingLevel ?? current?.thinkingLevel ?? "off") as ModelThinkingLevel;
    const thinkingLevel = model === undefined ? wanted : clampThinkingLevel(model, wanted);
    const cwd = request.cwd === undefined ? undefined : await app.resolveCwd(request.cwd);

    const change = {
        ...(request.model === undefined
            ? {}
            : { model: { provider: request.model.provider, modelId: request.model.modelId } }),
        thinkingLevel,
        ...(cwd === undefined ? {} : { cwd }),
    };

    if (request.pipPanel === true) {
        // Check and save together: a turn may have started while the picker was open.
        await app.harness.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, id);

            if (live.run !== undefined || (live.compactions?.length ?? 0) > 0) {
                throw new HttpError(409, "Lantern is working. Change its model when it is idle.");
            }

            Object.assign(await tx.doc(AgentDoc, id), change);
        }, context);
    } else {
        await conversation.configure(change, context);
    }

    if (cwd !== undefined && app.sessionMeta(id) !== undefined) {
        await app.harness.commit(async (tx) => {
            const meta = (await tx.doc(SessionsDoc)).items[String(id)];

            if (meta !== undefined) {
                meta.cwd = cwd;
            }
        }, context);
    }

    if (ref !== undefined && request.pipPanel !== true) {
        app.config.lastModel = { provider: ref.provider, modelId: ref.modelId, thinkingLevel };
    }

    const changes: string[] = [];
    const modelChanged =
        request.model !== undefined &&
        (request.model.provider !== current?.model?.provider ||
            request.model.modelId !== current?.model?.modelId);

    if (modelChanged) {
        changes.push(`switched the model to ${model?.name ?? request.model!.modelId}`);
        // Another model picked by hand: the session stops running as a router (`setRouter` sets it again).
        await app.harness.commit(async (tx) => {
            const doc = await tx.doc(RouterDoc, id);

            if (doc.router !== undefined) {
                delete doc.router;
            }
        }, context);
    }

    if (
        request.thinkingLevel !== undefined &&
        thinkingLevel !== (current?.thinkingLevel ?? "off")
    ) {
        changes.push(`set thinking to ${thinkingLevel}`);
    }

    if (cwd !== undefined && cwd !== current?.cwd) {
        changes.push(`moved the session to ${homePath(cwd)}`);
    }

    if (changes.length > 0) {
        await app.collab.activity(id, user, changes.join(" and "));
    }
}

/** Start a new context: HADAL no longer sees what came before, though everyone still can. An optional note carries over. */
export async function reset(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    note: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const handoff = optionalText(note, "note")?.trim() || undefined;

    if (handoff !== undefined && handoff.length > MAX_HANDOFF) {
        throw new HttpError(413, `Handoff notes are limited to ${MAX_HANDOFF} characters`);
    }

    await (await app.conversation(id)).reset(handoff, context);
    await app.collab.activity(
        id,
        user,
        handoff === undefined
            ? "started a new context"
            : "started a new context with a handoff note",
    );
}

/**
 * Set what HADAL is told in every request of a session, after its own system prompt: ground rules everyone here shares.
 * Empty text clears them. Subagents keep theirs: they say who the subagent is.
 */
export async function setInstructions(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    text: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (app.sessionMeta(id) === undefined) {
        throw new HttpError(400, "Only sessions have instructions for HADAL");
    }

    const instructions = (optionalText(text, "instructions") ?? "").trim();

    if (instructions.length > MAX_INSTRUCTIONS) {
        throw new HttpError(413, `Instructions are limited to ${MAX_INSTRUCTIONS} characters`);
    }

    const before = (await app.agentState(id))?.instructions ?? "";

    if (instructions === before) {
        return;
    }

    await (
        await app.conversation(id)
    ).configure({ instructions: instructions === "" ? null : instructions }, context);
    await app.collab.activity(
        id,
        user,
        instructions === ""
            ? "cleared the instructions for HADAL"
            : "changed the instructions for HADAL",
    );
}

export async function compact(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    instructions: string | undefined,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    // Lantern's summaries are its own, written by its extension's hook with outside text left out: while Lantern is off,
    // there is no hook, and Pi Durable's summary would read what came from outside as it is.
    const pip = app.pip.ownerOf(id) !== undefined;

    if (pip && !app.pip.available(user)) {
        throw new HttpError(409, "Lantern is turned off in Extensions.");
    }

    // Compacting asks the model for a summary, which costs like any other request.
    app.spend.check(user, id);
    const conversation = await app.conversation(id);
    const taskId = await conversation.compact(instructions, context);
    const done = pip ? "Lantern's context compacted." : "Compacted.";

    app.notice("info", pip ? "Compacting Lantern's context…" : "Compacting…", id);
    await app.collab.activity(id, user, "started compacting the context", false);
    void app.harness.waitForTask(taskId, context).then(
        (receipt) => {
            const outcome = receipt.state.outcome;

            if (outcome.status === "completed") {
                const { entryId, submissionId } = outcome.result;
                // Lantern's own summary could not be written: it declined, rather than let Pi Durable write one.
                const failed = pip ? app.pipCompaction.failure(Number(taskId)) : undefined;

                if (failed !== undefined) {
                    app.notice("error", `Lantern's context was not compacted: ${failed}`, id);
                } else {
                    app.notice(
                        "info",
                        entryId === undefined && submissionId === undefined
                            ? "Nothing to compact: the context fits in the recent window."
                            : done,
                        id,
                    );
                }
            } else if (outcome.status === "aborted") {
                app.notice("info", "Compaction aborted.", id);
            } else {
                const why = "error" in outcome ? outcome.error?.message : undefined;

                app.notice("error", `Compaction ${outcome.status}${why ? `: ${why}` : ""}`, id);
            }
        },
        (error: unknown) => app.notice("error", describe(error), id),
    );
}
