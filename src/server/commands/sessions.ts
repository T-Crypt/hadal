/**
 * Starting, continuing, updating, and archiving sessions, and the model a new session starts with.
 */
import { basename } from "node:path";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef, Tx } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { SessionsDoc } from "../docs.ts";
import { describe, HttpError, optionalText } from "../errors.ts";
import { writePiSession } from "../pi-sessions.ts";
import { globalModelSettings, projectModelDefault } from "../project-model.ts";
import { type CommandsContext, MAX_TITLE, context, oneLine } from "./shared.ts";
import { inPlace } from "./worktrees.ts";

/** What bulk archive matches: active sessions the person can see, by idle days, folder, model, or words. */
export type BulkArchiveRequest = {
    /** Count the matches and change nothing. */
    dryRun?: boolean;
    /** Only sessions whose effective activity is older than this many days (0 matches every age). */
    olderThanDays?: number;
    /** Part of the session's folder path, case-insensitive. */
    folder?: string;
    /** Part of the session's model id, case-insensitive. */
    model?: string;
    /** Words in the title, folder, or model, as archive search matches them, case-insensitive. */
    q?: string;
};

/** What a bulk archive did, or would do on a dry run. */
export type BulkArchiveResult = {
    dryRun: boolean;
    /** Active visible sessions matching the criteria, before the skipped ones are left out. */
    matched: number;
    /** Matches left alone: busy sessions and sessions with repeating schedules. */
    skipped: { busy: number; repeating: number };
    /** Matches bulk archive may archive (matched minus skipped). */
    eligible: number;
    /** Sessions archived now (0 on a dry run). */
    archived: number;
    archivedIds: number[];
    /** Commits completed, one per batch of at most 50 sessions. */
    batches: number;
    /** Eligible sessions not archived (all of them on a dry run, or after a failed batch). */
    remaining: number;
    remainingIds: number[];
    /** Why a later batch stopped the run; finished batches stay archived. */
    error?: string;
};

/** How many sessions one bulk archive commit changes. */
const BULK_ARCHIVE_BATCH = 50;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Start a session in a folder; with `worktree`, in a git worktree of its own made from that folder. */
export async function createSession(
    ctx: CommandsContext,
    user: User,
    request: { cwd?: string; title?: string; worktree?: unknown; client?: string },
    {
        projectDefaults = true,
        model,
        thinkingLevel,
        init,
    }: {
        projectDefaults?: boolean;
        /** A model the caller already checked: it replaces the default, in the commit that makes the session. */
        model?: ModelRef;
        thinkingLevel?: ModelThinkingLevel;
        /** Runs in the commit that makes the session, after its entry is written. */
        init?: (tx: Tx, id: ConversationId) => Promise<void>;
    } = {},
): Promise<{ id: ConversationId }> {
    const app = ctx.app;

    app.requireSteer(user);

    if (user.sessions !== undefined) {
        throw new HttpError(403, "You were invited to one session and cannot start new ones.");
    }

    const given = optionalText(request.title, "title");
    const title = (given === undefined ? undefined : oneLine(given)) || undefined;
    const requested = optionalText(request.cwd, "cwd") ?? app.defaultCwd;

    app.requireWorkspaceOwner(user, requested);
    const remote = app.workspaceScheme(requested) !== undefined;

    if (remote && request.worktree === true) {
        throw new HttpError(400, "Remote workspaces do not support worktrees.");
    }

    const folder = await app.resolveCwd(requested);
    const now = Date.now();

    return inPlace(
        ctx,
        folder,
        request.worktree === true,
        title ?? basename(folder),
        async ({ cwd, worktree }) => {
            // An internal caller about to apply a person's explicit model keeps its previous starting pair.
            const initial = defaultModelFor(
                ctx,
                undefined,
                projectDefaults && model === undefined && !remote ? cwd : undefined,
            );
            const conversation = await app.harness.createConversation(
                {
                    ownership: { kind: "ownerless" },
                    agent: {
                        cwd,
                        ...(model !== undefined
                            ? { model }
                            : initial.model === undefined
                              ? {}
                              : { model: initial.model }),
                        ...(thinkingLevel !== undefined
                            ? { thinkingLevel }
                            : initial.thinkingLevel === undefined
                              ? {}
                              : { thinkingLevel: initial.thinkingLevel }),
                    },
                    init: async (tx, id) => {
                        const sessions = await tx.doc(SessionsDoc);

                        sessions.items[String(id)] = {
                            cwd,
                            createdAt: now,
                            updatedAt: now,
                            createdBy: user.id,
                            ...(title === undefined ? {} : { title }),
                            ...(worktree === undefined ? {} : { worktree }),
                            ...(request.client === "terminal"
                                ? { client: "terminal" as const }
                                : {}),
                        };
                        await init?.(tx, id);
                    },
                },
                context,
            );

            return { id: conversation.id };
        },
    );
}

/**
 * Continue one of HADAL's sessions from the terminal here: a new session with its history, in its folder, with its model
 * when that one is signed in here (`pi-sessions.ts`). The owner's, as HADAL's own files are.
 */
export async function continuePiSession(
    ctx: CommandsContext,
    user: User,
    path: string,
): Promise<{ id: ConversationId }> {
    const app = ctx.app;
    const session = await app.piSessions.read(user, path);
    let cwd: string;

    try {
        cwd = app.workspace.checkDirectory(session.cwd);
    } catch {
        throw new HttpError(
            400,
            `The folder this HADAL session worked in is not there anymore: ${session.cwd}`,
        );
    }

    const start = defaultModelFor(ctx, session);
    const title = session.title.slice(0, MAX_TITLE);
    const now = Date.now();
    const conversation = await app.harness.createConversation(
        {
            ownership: { kind: "ownerless" },
            agent: {
                cwd,
                ...(start.model === undefined ? {} : { model: start.model }),
                ...(start.thinkingLevel === undefined
                    ? {}
                    : { thinkingLevel: start.thinkingLevel }),
            },
            init: async (tx, id) => {
                (await tx.doc(SessionsDoc)).items[String(id)] = {
                    cwd,
                    title,
                    createdAt: now,
                    updatedAt: now,
                    createdBy: user.id,
                    fromPi: { session: session.id, count: session.count },
                };
                await writePiSession(tx, id, session, {
                    session: session.id,
                    title: session.title,
                    file: path,
                });
            },
        },
        context,
    );

    return { id: conversation.id };
}

/** The model and thinking level a new session starts with now. */
export function defaultModel(ctx: CommandsContext): {
    model?: ModelRef;
    thinkingLevel?: ModelThinkingLevel;
} {
    return defaultModelFor(ctx);
}

/**
 * The model a new session starts with, always one a person chose: `prefer` (with its thinking level) when it is
 * signed in here, or else the owner's default, even when it is not signed in now: the session then shows that, and
 * its first message fails in sight, where another model would spend on what nobody chose for it. Without an owner's
 * default, ordinary sessions consult trusted project defaults in their final cwd, then the last picked model,
 * then HADAL's global default. A no-cwd caller (imports and Lantern itself) keeps the legacy default selection. Never
 * the first model there is: with none chosen, the session starts without a model, and someone picks one.
 */
function defaultModelFor(
    ctx: CommandsContext,
    prefer?: {
        model: { provider: string; modelId: string } | null;
        thinkingLevel: string;
    },
    cwd?: string,
): {
    model?: ModelRef;
    thinkingLevel?: ModelThinkingLevel;
} {
    const { models, config, settings } = ctx.app;
    const available = models.getAvailableSnapshot();
    const pick = (provider: string | undefined, id: string | undefined) =>
        provider === undefined || id === undefined
            ? undefined
            : available.find((model) => model.provider === provider && model.id === id);
    const last = config.lastModel;
    const preferred = pick(prefer?.model?.provider, prefer?.model?.modelId);
    const chosen = config.defaultModel;
    const owners =
        chosen === undefined ? undefined : models.getModel(chosen.provider, chosen.modelId);
    const defaults =
        chosen === undefined && cwd !== undefined ? globalModelSettings(cwd) : settings;
    const project =
        chosen === undefined && cwd !== undefined
            ? projectModelDefault(cwd, defaults, models)
            : undefined;
    const lastPicked =
        chosen === undefined && project === undefined
            ? pick(last?.provider, last?.modelId)
            : undefined;
    // Ordinary sessions must not inherit a different project's settings from the server's starting folder.
    // Imported sessions and Lantern's own conversation keep their existing selection behavior.
    const global = cwd === undefined ? undefined : defaults.getGlobalSettings();
    const pis =
        chosen === undefined && project === undefined && lastPicked === undefined
            ? pick(
                  cwd === undefined ? settings.getDefaultProvider() : global?.defaultProvider,
                  cwd === undefined ? settings.getDefaultModel() : global?.defaultModel,
              )
            : undefined;
    const model = preferred ?? owners ?? project?.model ?? lastPicked ?? pis;

    if (model === undefined) {
        return {};
    }

    const level = ((preferred !== undefined
        ? prefer?.thinkingLevel
        : owners !== undefined
          ? chosen?.thinkingLevel
          : project !== undefined
            ? project.thinkingLevel
            : lastPicked !== undefined
              ? last?.thinkingLevel
              : cwd === undefined
                ? settings.getDefaultThinkingLevel()
                : global?.defaultThinkingLevel) ?? "off") as ModelThinkingLevel;

    return {
        model: { provider: model.provider, modelId: model.id },
        thinkingLevel: clampThinkingLevel(model, level),
    };
}

export async function updateSession(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    patch: { title?: string; archived?: boolean },
): Promise<{ repeating: number }> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    optionalText(patch.title, "title");

    if (patch.archived !== undefined && typeof patch.archived !== "boolean") {
        throw new HttpError(400, "archived must be true or false");
    }

    const before = app.sessionMeta(id);

    if (patch.archived === false && before?.archived === true) {
        // A session coming back from the archive is active again: load its room state now.
        await app.ensureLoaded(id);
    }

    await app.harness.commit(async (tx) => {
        const sessions = await tx.doc(SessionsDoc);
        const meta = sessions.items[String(id)];

        if (meta === undefined) {
            throw new HttpError(404, "Not a session");
        }

        // A rename moves the session up the list. Archiving does not: brought back, or undone, it returns to where it was.
        if (patch.title !== undefined) {
            meta.title = oneLine(patch.title) || undefined;
            meta.updatedAt = Date.now();
        }

        if (patch.archived !== undefined) {
            meta.archived = patch.archived;
        }
    }, context);
    const title = patch.title === undefined ? undefined : oneLine(patch.title);

    if (title !== undefined && title !== "" && title !== before?.title) {
        await app.collab.activity(id, user, `renamed the session to “${title}”`);
    }

    if (patch.archived !== undefined && patch.archived !== (before?.archived === true)) {
        await app.collab.activity(
            id,
            user,
            patch.archived ? "archived the session" : "brought the session back from the archive",
        );
    }

    // Archiving leaves its repeating schedules running: the person is told how many.
    const repeating =
        patch.archived === true
            ? (await app.schedules.list(id)).filter((item) => item.every !== undefined).length
            : 0;

    return { repeating };
}

/**
 * Archive the active sessions `user` can see that match `request`, or with `dryRun` only count them. Real runs
 * commit at most 50 sessions in each commit and update tabs once per batch. A failed batch stops the run: earlier
 * batches stay archived and the result names what was archived and what remains. It only sets the archived flag,
 * leaving updatedAt, transcripts, folder-lock seals, and every other document as they were; busy sessions and
 * sessions with repeating schedules are skipped and reported. Nothing is deleted.
 */
export async function archiveSessions(
    ctx: CommandsContext,
    user: User,
    request: BulkArchiveRequest,
): Promise<BulkArchiveResult> {
    const app = ctx.app;

    app.requireSteer(user);

    if (request.dryRun !== undefined && typeof request.dryRun !== "boolean") {
        throw new HttpError(400, "dryRun must be true or false");
    }

    const q = (optionalText(request.q, "q") ?? "").trim().toLowerCase();
    const folder = (optionalText(request.folder, "folder") ?? "").trim().toLowerCase();
    const model = (optionalText(request.model, "model") ?? "").trim().toLowerCase();
    let olderThanDays: number | undefined;

    if (request.olderThanDays !== undefined && request.olderThanDays !== null) {
        if (
            typeof request.olderThanDays !== "number" ||
            !Number.isFinite(request.olderThanDays) ||
            request.olderThanDays < 0
        ) {
            throw new HttpError(400, "olderThanDays must be a number of days, 0 or more");
        }

        olderThanDays = request.olderThanDays;
    }

    const cutoff = olderThanDays === undefined ? undefined : app.now() - olderThanDays * DAY_MS;
    const matched = app.sessionList(user).sessions.filter((session) => {
        if (cutoff !== undefined && session.updatedAt >= cutoff) {
            return false;
        }

        if (q !== "" && !app.matchesSessionQuery(session, q)) {
            return false;
        }

        if (folder !== "" && !(session.cwd ?? "").toLowerCase().includes(folder)) {
            return false;
        }

        if (model !== "" && !(session.model ?? "").toLowerCase().includes(model)) {
            return false;
        }

        return true;
    });
    const skipped = { busy: 0, repeating: 0 };
    const eligible: number[] = [];

    for (const session of matched) {
        const id = session.id as unknown as ConversationId;

        // A session at work stays active. Auto-archive skips busy sessions for the same reason.
        if (session.busy === true) {
            skipped.busy += 1;
            continue;
        }

        // A repeating schedule keeps writing to a session nobody looks at; skip it and say how many were skipped.
        const repeating = (await app.schedules.list(id)).some((item) => item.every !== undefined);

        if (repeating) {
            skipped.repeating += 1;
            continue;
        }

        eligible.push(Number(id));
    }

    const dryRun = request.dryRun === true;
    const base = {
        dryRun,
        matched: matched.length,
        skipped,
        eligible: eligible.length,
    };

    if (dryRun) {
        return {
            ...base,
            archived: 0,
            archivedIds: [],
            batches: 0,
            remaining: eligible.length,
            remainingIds: [...eligible],
        };
    }

    const archivedIds: number[] = [];
    let batches = 0;
    let error: string | undefined;

    for (let start = 0; start < eligible.length; start += BULK_ARCHIVE_BATCH) {
        const chunk = eligible.slice(start, start + BULK_ARCHIVE_BATCH);
        let done: number[];

        try {
            done = await app.harness.commit(async (tx) => {
                const sessions = await tx.doc(SessionsDoc);
                const changed: number[] = [];

                for (const id of chunk) {
                    const meta = sessions.items[String(id)];

                    if (meta === undefined || meta.pip !== undefined || meta.archived === true) {
                        continue;
                    }

                    // Only the archive flag changes: archiving does not move a session up the list.
                    meta.archived = true;
                    changed.push(id);
                }

                return changed;
            }, context);
        } catch (cause) {
            error = describe(cause);
            break;
        }

        if (done.length > 0) {
            archivedIds.push(...done);
            batches += 1;
            // Once per batch, not once per session: tabs update their active list and archive count together.
            app.flushSessionList();
        }
    }

    const archived = new Set(archivedIds);
    const remainingIds = eligible.filter((id) => !archived.has(id));

    return {
        ...base,
        archived: archivedIds.length,
        archivedIds,
        batches,
        remaining: remainingIds.length,
        remainingIds,
        ...(error === undefined ? {} : { error }),
    };
}
