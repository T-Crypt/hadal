/**
 * Auto-archive keeps HADAL lean by archiving sessions that have been idle for a set number of days. It only sets the
 * archived flag, so nothing is deleted and a person can bring a session back from the archive.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import { SessionsDoc } from "./docs.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 50;
const MAX_DAYS = 3650;

export type AutoArchiveResult = { archived: number; batches: number; skipped: number };

export class AutoArchive {
    readonly #app: PocketApp;
    #idleDays = 30;
    #running = false;

    constructor(app: PocketApp) {
        this.#app = app;
    }

    /** Days without messages or runs before a session is archived. 0 turns archiving off. */
    get idleDays(): number {
        return this.#idleDays;
    }

    set idleDays(value: number) {
        const days = Math.trunc(value);

        this.#idleDays = Number.isFinite(days) ? Math.min(MAX_DAYS, Math.max(0, days)) : 0;
    }

    /** Archive each idle session that has no run and no repeating schedule. Only one run goes at a time. */
    async run(now = Date.now()): Promise<AutoArchiveResult> {
        const result = { archived: 0, batches: 0, skipped: 0 };

        if (this.#idleDays <= 0 || this.#running) {
            return result;
        }

        this.#running = true;

        try {
            const app = this.#app;
            const cutoff = now - this.#idleDays * DAY_MS;
            const sessions = app.sessions();
            const candidates: ConversationId[] = [];

            for (const session of sessions) {
                if (session.archived === true || session.busy || session.updatedAt >= cutoff) {
                    result.skipped += 1;
                    continue;
                }

                const id = session.id as unknown as ConversationId;
                const schedules = await app.schedules.list(id);

                if (schedules.some((item) => item.every !== undefined)) {
                    result.skipped += 1;
                    continue;
                }

                candidates.push(id);
            }

            for (let start = 0; start < candidates.length; start += BATCH) {
                const chunk = candidates.slice(start, start + BATCH);
                const changed = await app.harness.commit(async (tx) => {
                    const doc = await tx.doc(SessionsDoc);
                    let count = 0;

                    for (const id of chunk) {
                        const meta = doc.items[String(id)];

                        if (meta === undefined || meta.archived === true) {
                            continue;
                        }

                        meta.archived = true;
                        count += 1;
                    }

                    return count;
                }, BACKGROUND_CONTEXT);

                if (changed > 0) {
                    result.archived += changed;
                    result.batches += 1;
                }
            }

            const log = (app as { log?: (line: string) => void }).log;

            if (result.archived > 0 && typeof log === "function") {
                log.call(
                    app,
                    `Auto-archive archived ${result.archived} idle session${result.archived === 1 ? "" : "s"}.`,
                );
            }

            return result;
        } finally {
            this.#running = false;
        }
    }
}
