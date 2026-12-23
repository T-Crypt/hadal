/**
 * Webhooks and repository watches people manage: listing them, adding one, and removing one.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { snippet } from "../projection.ts";
import type { CommandsContext } from "./shared.ts";

/**
 * The webhooks a person may manage, each with where it sends (a session's title, or Lantern), and the address other
 * services reach this server at, when it has a public one.
 */
export async function hooks(ctx: CommandsContext, user: User) {
    const app = ctx.app;
    const hooks = (await app.hooks.list(user)).map((hook) => {
        const target = hook.target as unknown as ConversationId;
        const meta = app.sessionMeta(target);

        return {
            ...hook,
            // A session the person can no longer open keeps its title to itself.
            targetTitle:
                meta?.pip !== undefined
                    ? "Lantern"
                    : app.canSee(user, target)
                      ? (meta?.title ?? "New session")
                      : "a session you cannot open",
            pip: meta?.pip !== undefined,
        };
    });

    // Repository watches (`repo-watches.ts`), which Lantern sets up: shown with the hooks, to see and remove.
    const repoWatches = (await app.repoWatches.list(user)).map((watch) => {
        const target = watch.target as unknown as ConversationId;
        const meta = app.sessionMeta(target);

        return {
            ...watch,
            targetTitle:
                meta?.pip !== undefined
                    ? "Lantern"
                    : app.canSee(user, target)
                      ? (meta?.title ?? "New session")
                      : "a session you cannot open",
            pip: meta?.pip !== undefined,
        };
    });

    return { hooks, repoWatches, base: app.access?.url ?? null };
}

/** Make a webhook that messages a session (or Lantern) for this person. */
export async function addHook(
    ctx: CommandsContext,
    user: User,
    body: {
        target?: unknown;
        name?: unknown;
        instructions?: unknown;
        signed?: unknown;
        anyone?: unknown;
    },
) {
    const app = ctx.app;
    // "pip": this person's Lantern, made now if they have none yet.
    const target =
        body.target === "pip" && app.pip.available(user)
            ? Number(await app.pip.ensure(user))
            : Number(body.target);

    if (!Number.isSafeInteger(target) || target < 0) {
        throw new HttpError(400, "Say which session the webhook messages.");
    }

    const id = target as unknown as ConversationId;
    const hook = await app.hooks.add(user, id, body);

    if (app.sessionMeta(id)?.pip === undefined) {
        await app.collab.activity(id, user, `made the webhook “${snippet(hook.name, 60)}”`);
    }

    return hook;
}

export async function removeHook(ctx: CommandsContext, user: User, hookId: string): Promise<void> {
    const app = ctx.app;
    const hook = await app.hooks.remove(user, hookId);
    const target = hook.target as unknown as ConversationId;

    // No line where the remover can no longer go.
    if (
        app.sessionMeta(target) !== undefined &&
        app.sessionMeta(target)?.pip === undefined &&
        app.canSee(user, target)
    ) {
        await app.collab.activity(target, user, `removed the webhook “${snippet(hook.name, 60)}”`);
    }
}
