/**
 * Pull request watches: watching a session's pull request and stopping the watch.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { optionalText } from "../errors.ts";
import { snippet } from "../projection.ts";
import type { CommandsContext } from "./shared.ts";

/** Watch the session's pull request (its branch's, or `pr`): HADAL hears of failed checks, conflicts, and reviews. */
export async function watchPr(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    pr: unknown,
): Promise<{ number: number }> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    app.spend.check(user, id);
    const asked = optionalText(pr, "pr");
    const watch = await app.watches.start(id, user.id, asked === undefined ? {} : { pr: asked });

    await app.collab.activity(
        id,
        user,
        `started watching PR #${watch.number} “${snippet(watch.title, 60)}”`,
    );

    return { number: watch.number };
}

/** Stop watching the session's pull request, or clear a watch that ended. */
export async function unwatchPr(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const watch = await app.watches.stop(id);

    if (watch?.status === "watching") {
        await app.collab.activity(id, user, `stopped watching PR #${watch.number}`);
    }
}
