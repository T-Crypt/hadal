/**
 * The commit coordinator: Pi Durable publishes every commit, and what the app keeps in memory follows it. Spend
 * counts usage first, then each document change updates the state, rooms, extensions, and session list, and attribution
 * notes who each message is for. A commit listener may not commit, so follow-up writes happen after it.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UsageDoc } from "@earendil-works/pi-durable";
import type {
    AgentState,
    CommitPublication,
    ConversationId,
    DocumentCommitChange,
    Harness,
    LiveState,
    UsageState,
} from "@earendil-works/pi-durable";
import type { Alerts } from "../alerts.ts";
import type { AppEventBus } from "../app-events.ts";
import type { Attribution } from "../attribution.ts";
import type { CacheKeeper } from "../cache-keeper.ts";
import type { FolderFavorites } from "../folder-favorites.ts";
import type { Ledger } from "../ledger/ledger.ts";
import type { Memory } from "../memory.ts";
import type { PipCompaction } from "../pip-compact.ts";
import type { Providers } from "../providers.ts";
import type { Spend } from "../spend.ts";
import {
    BackgroundDoc,
    type BackgroundTask,
    ChatDoc,
    type ChatMessage,
    FolderFavoritesDoc,
    MemoryDoc,
    type SessionMeta,
    SessionActivityDoc,
    SessionsDoc,
    SpendDoc,
    SubagentsDoc,
    TurnsDoc,
} from "../docs.ts";
import { describe } from "../errors.ts";
import { ROOM_DOCS } from "../room.ts";
import { failureText, type ConversationLifecycle } from "./lifecycle.ts";
import type { Rooms } from "./rooms.ts";
import type { Clients } from "./clients.ts";
import { type ConversationState, type SubagentsValue } from "./state.ts";

const context = BACKGROUND_CONTEXT;

export interface CommitsContext {
    state: ConversationState;
    lifecycle: ConversationLifecycle;
    rooms: Rooms;
    clients: Clients;
    attribution: Attribution;
    spend: Spend;
    providers: Providers;
    alerts: Alerts;
    cacheKeeper: CacheKeeper;
    pipCompaction: PipCompaction;
    events: AppEventBus;
    folderFavorites: FolderFavorites;
    memory: Memory;
    ledger: Ledger;
    harness(): Harness;
    scheduleSessions(): void;
    log(line: string): void;
}

export class Commits {
    readonly #ctx: CommitsContext;

    constructor(ctx: CommitsContext) {
        this.#ctx = ctx;
    }

    /** Every commit, as Pi Durable publishes it: what the app keeps in memory follows it, and so do the open views. */
    committed(publication: CommitPublication): void {
        const state = this.#ctx.state;
        let sessionsChanged = false;
        let alreadyPaid = false;
        // How each run in this commit stopped, read before the live document ends it: both land here, in either order.
        const failedNow = new Map<ConversationId, string>();
        const abortedNow = new Set<ConversationId>();

        for (const change of publication.changes) {
            if (change.type !== "submission") {
                continue;
            }

            const text = failureText(change.value.status, change.value.reason, change.value.detail);

            if (text !== undefined) {
                failedNow.set(change.value.conversationId, text);
            } else if (change.value.status === "unanswered" && change.value.reason === "aborted") {
                abortedNow.add(change.value.conversationId);
            }
        }

        // Auxiliary requests pay their captured person in the same commit as usage, in either document order.
        // A commit with both documents must pay every usage change. Normal spend counts never change UsageDoc.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === SpendDoc.definition.kind &&
                change.kind === "change"
            ) {
                this.#ctx.spend.countedChanged(change.value as { people: Record<string, number> });
                alreadyPaid = true;
            }
        }

        // Usage in a commit is from the work that was going on before it: it is counted before a message the same
        // commit places changes whom HADAL works for.
        for (const change of publication.changes) {
            if (
                change.type === "document" &&
                change.record.kind === UsageDoc.definition.kind &&
                change.conversationId !== undefined
            ) {
                this.#ctx.spend.usageChanged(
                    change.conversationId,
                    change.kind === "change" ? (change.value as UsageState) : null,
                    alreadyPaid,
                );

                // A team's top session with a limit shows the team's spend: it follows a linked session's too.
                const root = state.rootOf(change.conversationId);
                const top = this.#ctx.spend.teamRoot(root);

                if (top !== root && state.meta(top)?.budget !== undefined) {
                    this.#ctx.rooms.with(top, (room) => room.schedule());
                }
            }
        }

        for (const change of publication.changes) {
            if (change.type === "document") {
                if (this.#documentCommitted(change, failedNow, abortedNow)) {
                    sessionsChanged = true;
                }
            } else if (change.type === "submission") {
                this.#ctx.attribution.submissionCommitted(change.value);

                // A run that failed because its provider's sign-in could not be renewed marks that provider; one that
                // was answered shows its provider works, and a mark it had (signed in again in HADAL's terminal app, say)
                // is asked again.
                if (change.value.status === "unanswered" && change.value.reason === "model_error") {
                    this.#ctx.providers.runFailed(change.value.detail);
                } else if (change.value.status === "done") {
                    const provider = state.agentOf(change.value.conversationId)?.model?.provider;

                    if (provider !== undefined) {
                        this.#ctx.providers.runAnswered(provider);
                    }
                }

                // Its run failed: the commit that settles it ends the run too, so the list hears of both at once.
                // The line is stored too, so the next process still knows; a new run clears that record.
                const text = failedNow.get(change.value.conversationId);

                if (
                    text !== undefined &&
                    state.hasSession(change.value.conversationId) &&
                    !state.hasFailure(change.value.conversationId)
                ) {
                    state.setFailure(change.value.conversationId, text);
                    this.#ctx.lifecycle.storeRunFailure(change.value.conversationId, text);
                    sessionsChanged = true;
                }
            }
        }

        if (sessionsChanged) {
            this.#ctx.scheduleSessions();
        }
    }

    /**
     * HADAL started work in session `id` at `at`: it moves up the list, as a message sent there does, whatever started it
     * (a scheduled message, a subagent's report, a message sent again after a restart). One moved up since `at` (a
     * message through `Commands.submit` moves it too) is left as it is. A commit listener may not commit, so this commits
     * after it.
     */
    movedUp(id: ConversationId, at: number): void {
        const harness = this.#ctx.harness();

        setImmediate(() => {
            harness
                .commit(async (tx) => {
                    const meta = (await tx.doc(SessionsDoc)).items[String(id)];

                    if (meta === undefined || meta.updatedAt >= at) {
                        return;
                    }

                    const activity = await tx.doc(SessionActivityDoc, id);

                    if (activity.at < at) {
                        activity.at = Date.now();
                    }
                }, context)
                .catch((error: unknown) =>
                    this.#ctx.log(`session not moved up: ${describe(error)}`),
                );
        });
    }

    /** A document changed: the views that show it update. True when the session list changed too. */
    #documentCommitted(
        change: Extract<DocumentCommitChange, { type: "document" }>,
        failedNow: ReadonlyMap<ConversationId, string>,
        abortedNow: ReadonlySet<ConversationId>,
    ): boolean {
        const state = this.#ctx.state;
        const kind = change.record.kind;
        const id = change.conversationId;
        // A retired document reads as none.
        const value = change.kind === "change" ? change.value : null;
        let sessionsChanged = false;

        if (
            kind === BackgroundDoc.definition.kind &&
            id !== undefined &&
            this.#ctx.lifecycle.noteBackground(
                id,
                value as { items: Record<string, BackgroundTask> } | null,
            )
        ) {
            sessionsChanged = true;
        }

        if (kind === "pi.live" && id !== undefined) {
            const busy = (value as LiveState | null)?.run !== undefined;

            // A compaction asks the model too (an idle session's manual one has no run): it may wait for a limit.
            if (((value as LiveState | null)?.compactions?.length ?? 0) > 0) {
                state.setCompacting(id, true);
            } else {
                state.setCompacting(id, false);
            }

            if (busy !== state.isBusy(id)) {
                const session = Number(state.rootOf(id));
                const failure = busy ? undefined : (failedNow.get(id) ?? state.failureOf(id));
                const outcome =
                    failure !== undefined ? "failed" : abortedNow.has(id) ? "aborted" : "done";

                // For extensions (`host.on`): Lantern's runs are its person's alone.
                if (state.meta(session)?.pip === undefined) {
                    this.#ctx.events.emit(busy ? "run.started" : "run.ended", {
                        conversationId: Number(id),
                        session,
                        ...(busy
                            ? {}
                            : {
                                  outcome,
                                  ...(failure === undefined ? {} : { failure }),
                              }),
                    });
                }

                if (busy) {
                    const run = (value as LiveState | null)?.run;

                    state.setBusy(id, true);
                    // A new run starts over: whether it fails is its own to say.
                    state.clearFailure(id);
                    this.#ctx.lifecycle.storeRunFailure(id, undefined);
                    this.#ctx.ledger.runStarted(
                        Number(id),
                        run?.taskId === undefined ? undefined : String(run.taskId),
                        state.agentOf(id)?.model,
                    );

                    if (state.hasSession(id)) {
                        this.movedUp(id, Date.now());
                    }
                } else {
                    state.setBusy(id, false);
                    this.#ctx.ledger.runEnded(Number(id), outcome, failure);
                }

                sessionsChanged = true;
                this.#ctx.alerts.runChanged(id, busy, failure);

                if (!busy) {
                    this.#ctx.spend.runEnded(id);
                    // No request follows the last tool call of a run that ended or was stopped (Lantern's runs too).
                    this.#ctx.cacheKeeper.runEnded(Number(id));
                    this.#ctx.pipCompaction.runEnded(id);

                    if (state.hasSession(id)) {
                        state.setEndedAt(id, Date.now());
                    }
                }

                // A parent shows its subagents' busy state.
                this.#ctx.rooms.each((room) => {
                    if (
                        Object.values(room.subagents).some((record) => record.conversationId === id)
                    ) {
                        room.schedule();
                    }
                });
            }
        } else if (kind === "pi.agent" && id !== undefined) {
            if (value !== null) {
                state.setAgent(id, value as AgentState);
            }

            const parent = state.parentOf(id);

            // A subagent's row in its parent's subagents bar shows its model.
            if (parent !== undefined) {
                this.#ctx.rooms.with(parent, (room) => room.schedule());
            }

            sessionsChanged = true;
        } else if (kind === SessionActivityDoc.definition.kind && id !== undefined) {
            const at = (value as { at?: number } | null)?.at;
            const meta = state.meta(id);

            if (at === undefined) {
                state.clearActivity(String(id));
            } else {
                state.setActivity(String(id), at);

                if (meta !== undefined && meta.pip === undefined) {
                    const updatedAt = Math.max(meta.updatedAt, at);

                    this.#ctx.clients.sendSessionTouched(id, updatedAt);
                }
            }
        } else if (kind === SessionsDoc.definition.kind) {
            const before = state.setSessions(
                (value as { items?: Record<string, SessionMeta> } | null)?.items ?? {},
            );

            sessionsChanged = true;
            this.#sessionEvents(before, state.sessions);
            state.pruneActivity();

            // Views show a session's title, limit, and worktree from here.
            this.#ctx.rooms.each((room) => room.schedule());
        } else if (kind === FolderFavoritesDoc.definition.kind) {
            this.#ctx.folderFavorites.committed(
                value as { users: Record<string, string[]> } | null,
            );
        } else if (kind === MemoryDoc.definition.kind) {
            this.#ctx.memory.committed();
        } else if (ROOM_DOCS.has(kind) && id !== undefined) {
            if (kind === ChatDoc.definition.kind) {
                if (state.noteChat(id, (value as { messages?: ChatMessage[] } | null)?.messages)) {
                    sessionsChanged = true;
                }
            } else if (kind === SubagentsDoc.definition.kind) {
                state.noteSubagents(id, value as SubagentsValue | null);
                // The list counts each session's subagents, and the board lists them.
                sessionsChanged = true;
            }

            this.#ctx.rooms.with(id, (room) =>
                room.setDoc(kind, value as Record<string, unknown> | null),
            );

            if (kind === TurnsDoc.definition.kind) {
                this.#ctx.rooms.each((room) => {
                    if (room.id !== id && state.rootOf(room.id) === id) {
                        room.setDoc(kind, value as Record<string, unknown> | null);
                    }
                });
            }
        }

        return sessionsChanged;
    }

    /** What changed in the session list, as events for extensions (`host.on`). Lantern's conversations send none. */
    #sessionEvents(before: Record<string, SessionMeta>, after: Record<string, SessionMeta>): void {
        for (const [key, meta] of Object.entries(after)) {
            const was = before[key];
            const conversationId = Number(key);

            if (meta.pip !== undefined) {
                continue;
            }

            if (was === undefined) {
                this.#ctx.events.emit("session.created", {
                    conversationId,
                    cwd: meta.cwd,
                    ...(meta.createdBy === undefined ? {} : { createdBy: meta.createdBy }),
                    ...(meta.forkedFrom === undefined ? {} : { forkedFrom: meta.forkedFrom.id }),
                    ...(meta.linkedFrom === undefined ? {} : { linkedFrom: meta.linkedFrom.id }),
                });
                continue;
            }

            if ((meta.title ?? "") !== (was.title ?? "") && meta.title !== undefined) {
                this.#ctx.events.emit("session.renamed", { conversationId, title: meta.title });
            }

            if ((meta.archived === true) !== (was.archived === true)) {
                this.#ctx.events.emit("session.archived", {
                    conversationId,
                    archived: meta.archived === true,
                });
            }
        }
    }
}
