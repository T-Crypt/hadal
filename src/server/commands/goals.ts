/**
 * Goals: HADAL keeps working until a command passes, and dropping the goal.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { HttpError, optionalText } from "../errors.ts";
import { snippet } from "../projection.ts";
import type { CommandsContext } from "./shared.ts";

/** HADAL keeps working until `command` passes, checked after each of its answers. */
export async function setGoal(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    command: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (app.sessionMeta(id) === undefined) {
        throw new HttpError(400, "Only sessions can have a goal");
    }

    const goal = await app.goals.set(id, user.id, optionalText(command, "command") ?? "");

    await app.collab.activity(
        id,
        user,
        `set a goal: keep going until \`${snippet(goal.command, 80)}\` passes`,
    );
}

/** Drop the goal: HADAL stops checking. Anyone who can steer may, as with stopping a run. */
export async function clearGoal(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    app.requireSteer(user);
    const goal = await app.goals.get(id);

    if (!(await app.goals.clear(id)) || goal === undefined) {
        return;
    }

    if (goal.status === "working") {
        await app.collab.activity(id, user, `dropped the goal \`${snippet(goal.command, 80)}\``);
    }
}
