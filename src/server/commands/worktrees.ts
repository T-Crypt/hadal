/**
 * Worktrees for sessions: making a new session's worktree and removing a session's own.
 */
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { SessionsDoc } from "../docs.ts";
import { describe, HttpError } from "../errors.ts";
import { homePath } from "../paths.ts";
import {
    type Worktree,
    createWorktree,
    discardWorktree,
    inWorktree,
    removeWorktree as removeGitWorktree,
    sourceFolders,
} from "../worktrees.ts";
import { type CommandsContext, context } from "./shared.ts";

/** Where a new session works: a folder, and the worktree it is in when the session has one of its own. */
export type Place = { cwd: string; worktree?: Worktree; skipped: string[] };

/**
 * Run `create` with the folder a new session works in: `cwd` itself, or, when `isolated`, the matching folder in a
 * new git worktree made from it, named after `label`. A worktree whose session `create` did not make is discarded.
 */
export async function inPlace<T>(
    ctx: CommandsContext,
    cwd: string,
    isolated: boolean,
    label: string,
    create: (place: Place) => Promise<T>,
): Promise<T> {
    if (!isolated) {
        return create({ cwd, skipped: [] });
    }

    const made = await createWorktree(cwd, join(ctx.app.dataDir, "worktrees"), label);

    try {
        return await create(made);
    } catch (error) {
        await discardWorktree(made.worktree).catch((cleanup: unknown) =>
            ctx.app.log(`worktree ${made.worktree.path} left behind: ${describe(cleanup)}`),
        );

        throw error;
    }
}

/** Remove a session's worktree folder; its branch stays. One with uncommitted changes stays too, unless `force`. */
export async function removeSessionWorktree(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    force: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const worktree = app.sessionMeta(id)?.worktree;

    if (app.workspaceScheme(app.cwdOf(id)) !== undefined) {
        throw new HttpError(400, "Remote workspaces do not support worktrees.");
    }

    if (worktree === undefined) {
        throw new HttpError(404, "This session has no worktree");
    }

    const inside = (cwd: string) => inWorktree(worktree, cwd);

    // Anything at work there would lose its folder: this session's runs, its subagents', or another session's.
    if (app.busyConversations().some((busy) => inside(app.cwdOf(busy)))) {
        throw new HttpError(409, "HADAL is working in the worktree: stop it first.");
    }

    // A fork made without a worktree of its own works in this one.
    const sharing = app
        .sessions()
        .find(
            (session) =>
                session.id !== Number(id) &&
                inside(app.cwdOf(session.id as unknown as ConversationId)),
        );

    if (sharing !== undefined) {
        throw new HttpError(
            409,
            `“${sharing.title ?? "New session"}” works in this worktree too. Move it to another folder first.`,
        );
    }

    const back = await sourceFolders(worktree);
    const moves = app
        .conversationsOf(id)
        .filter((each) => inside(app.cwdOf(each)))
        .map((each) => ({ id: each, cwd: back(app.cwdOf(each)) }));

    await removeGitWorktree(worktree, force === true);

    // The session and its subagents go back to the folders the worktree came from.
    for (const move of moves) {
        await (await app.conversation(move.id)).configure({ cwd: move.cwd }, context);
    }

    const cwd = app.cwdOf(id);

    await app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta === undefined) {
            return;
        }

        delete meta.worktree;
        meta.cwd = cwd;
    }, context);
    await app.collab.activity(
        id,
        user,
        `removed the worktree; the branch ${worktree.branch} stays, and HADAL works in ${homePath(cwd)} again`,
    );
}
