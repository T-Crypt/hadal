/**
 * Auto-archive keeps HADAL lean by archiving sessions that have been idle for a set number of days. Archiving only
 * sets the archived flag: nothing is deleted, and an archived session can be brought back. Its one setting is the
 * number of idle days, and 0 turns it off.
 */
import { defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";

const FIRST_RUN_MS = 2 * 60 * 1000;
const EVERY_RUN_MS = 6 * 60 * 60 * 1000;

export default function createAutoArchive(host: PocketHost, web: ExtensionWeb) {
    const autoArchive = (host as Partial<PocketHost>).autoArchive;

    if (autoArchive === undefined) {
        return defineExtension({ name: "pocket-auto-archive" });
    }

    web.settings([
        {
            name: "idleDays",
            label: "Auto-archive idle sessions after (days)",
            description:
                "Sessions with no messages or runs for this many days are archived. Archiving only sets the archived flag and deletes nothing, so a session can be brought back from the Archived tab. 0 turns it off.",
            type: "number",
            default: 30,
            min: 0,
            max: 3650,
        },
    ]);

    const apply = () => {
        const value = web.setting("idleDays");

        autoArchive.idleDays = typeof value === "number" ? value : 30;
    };

    apply();
    web.onDispose(web.onSettings(apply));

    let timer: NodeJS.Timeout | undefined;
    let stopped = false;

    const schedule = (delay: number) => {
        timer = setTimeout(() => {
            timer = undefined;
            void run();
        }, delay);
        timer.unref();
    };

    const run = async () => {
        try {
            await autoArchive.run();
        } catch (error) {
            host.notice(
                "warning",
                `Auto-archive failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }

        if (!stopped) {
            schedule(EVERY_RUN_MS);
        }
    };

    schedule(FIRST_RUN_MS);
    web.onDispose(() => {
        stopped = true;

        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    });

    return defineExtension({ name: "pocket-auto-archive" });
}
