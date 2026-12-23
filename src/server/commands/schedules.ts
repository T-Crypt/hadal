/**
 * Scheduled messages: setting one up for later or on repeat, and cancelling it.
 */
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { type Schedule } from "../docs.ts";
import { HttpError, optionalText } from "../errors.ts";
import { snippet } from "../projection.ts";
import { describeMoment, describeRepeat, knownZone } from "../when.ts";
import { type CommandsContext } from "./shared.ts";

/** Set up a message to HADAL for later, or on repeat: `when` is when, then what it says (`in 2h check the deploy`). */
export async function schedule(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: { when?: unknown; zone?: unknown },
): Promise<Schedule> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const zone = optionalText(request.zone, "zone");

    if (zone !== undefined && !knownZone(zone)) {
        throw new HttpError(400, `Unknown time zone ${zone}`);
    }

    app.spend.check(user, id);
    const schedule = await app.schedules.add(id, {
        when: optionalText(request.when, "when") ?? "",
        by: user,
        ...(zone === undefined ? {} : { zone }),
    });
    const when =
        schedule.every === undefined
            ? `for ${describeMoment(schedule.next, schedule.zone)}`
            : describeRepeat(schedule.every);

    await app.collab.activity(id, user, `scheduled “${snippet(schedule.text, 60)}” ${when}`);

    return schedule;
}

export async function cancelSchedule(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    scheduleId: string,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    const schedule = await app.schedules.cancel(id, scheduleId);

    if (schedule === undefined) {
        throw new HttpError(404, "No such scheduled message");
    }

    await app.collab.activity(id, user, `cancelled the scheduled “${snippet(schedule.text, 60)}”`);
}
