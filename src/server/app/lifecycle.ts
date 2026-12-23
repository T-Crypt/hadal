/**
 * What the server reads back from storage: the state kept in memory at startup (`recover`), a cold archived session
 * loaded when its room opens or a request needs it, the failure line a session should show after a restart, and the
 * bounded spend reconciliation that follows startup. The heavy documents of an idle archived session stay unread until
 * it is needed.
 */
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, LiveDoc } from "@earendil-works/pi-durable";
import type {
    AgentState,
    ConversationId,
    Cursor,
    Harness,
    SubmissionRecord,
    Storage,
} from "@earendil-works/pi-durable";
import type { BackgroundTasks } from "../background.ts";
import type { Attribution, Missing } from "../attribution.ts";
import {
    AuthorsDoc,
    BackgroundDoc,
    type BackgroundTask,
    ChatDoc,
    type ChatMessage,
    RunFailureDoc,
    SessionActivityDoc,
    SessionsDoc,
    SubagentsDoc,
} from "../docs.ts";
import { describe } from "../errors.ts";
import { whyUnanswered } from "../subagent-runs.ts";
import type { ConversationState, SubagentsValue } from "./state.ts";

const context = BACKGROUND_CONTEXT;

/**
 * How a run that failed leaves its messages: the model or its provider answered with an error, no model was there to
 * ask, the run broke, or the server stopped while the model answered and no retry was left (`interrupted`, since HADAL
 * Durable 1.5). Stopped (`aborted`), cleared (`reset`), and replaced (`stale`) runs did not fail.
 */
const FAILED_RUN = new Set(["model_error", "no_model", "faulted", "interrupted"]);

/** The session list goes to every tab on each change: these bound what it carries. */
const FAILURE_TEXT = 120;

/** The short failure line the session list and extensions share, or none when the run did not fail. */
export function failureText(
    status: string,
    reason: string | undefined,
    detail: unknown,
): string | undefined {
    if (status !== "unanswered" || reason === undefined || !FAILED_RUN.has(reason)) {
        return undefined;
    }

    return whyUnanswered(reason, detail).slice(0, FAILURE_TEXT);
}

/** The room documents already read for a cold conversation when it opens, so its lazy load does not read them again. */
export type RoomSeed = {
    authors?: { entries: Record<string, string>; requesters?: Record<string, string> };
    chat?: { messages: ChatMessage[] };
    subagents?: SubagentsValue | null;
};

/** What startup recovered, for the bounded cold-spend reconciliation that follows it. */
export type Recovery = {
    /** Every conversation's id. */
    conversations: ConversationId[];
    /** Idle archived conversations whose heavy documents were left unread until their room opens. */
    cold: Set<ConversationId>;
    /** Cold conversations to check for uncounted spend, most recently active session first. */
    reconcile: ConversationId[];
};

export interface LifecycleContext {
    state: ConversationState;
    attribution: Attribution;
    background: BackgroundTasks;
    harness(): Harness;
    hasClients(): boolean;
    scheduleSessions(): void;
    log(line: string): void;
}

export class ConversationLifecycle {
    readonly #ctx: LifecycleContext;
    /** Conversations whose heavy documents are loaded: warm at startup, or cold loaded on demand. */
    readonly #hydrated = new Set<ConversationId>();
    /** Loads in progress, by conversation, so a cold conversation's heavy documents are read once. */
    readonly #hydrating = new Map<ConversationId, Promise<Missing[]>>();
    /** Session roots whose whole tree (root and subagents) is loaded. */
    readonly #hydratedTrees = new Set<ConversationId>();
    /** Tree loads in progress, by session root. */
    readonly #hydratingTrees = new Map<ConversationId, Promise<void>>();
    /** Pi Durable's storage, kept for lazy loads after startup. */
    #storage: Storage | undefined;

    constructor(ctx: LifecycleContext) {
        this.#ctx = ctx;
    }

    /** Keep the storage open at startup, for cold documents read later. */
    setStorage(storage: Storage): void {
        this.#storage = storage;
    }

    /**
     * What this process keeps in memory about every conversation, read back from storage at startup: every live run,
     * every catalogue session's activity, and the heavy documents (agent, chat, authors, subagents, background, and the
     * failure line) only for active sessions or busy archived sessions. An idle archived session's heavy documents load
     * when its room opens. Authors a crash kept out of the authors documents are written back, in one commit. Returns
     * every conversation's id, and the cold archived conversations for the bounded spend reconciliation.
     */
    async recover(storage: Storage): Promise<Recovery> {
        const state = this.#ctx.state;
        const harness = this.#ctx.harness();

        this.#storage = storage;
        state.setSessions((await harness.snapshot(SessionsDoc, context))?.items ?? {});
        const conversations: ConversationId[] = [];
        const records: { id: ConversationId; owner?: ConversationId }[] = [];
        let cursor: Cursor | undefined;

        do {
            const page = await harness.commit(
                (tx) => tx.scanConversations({}, 256, cursor),
                context,
            );

            for (const record of page.items) {
                conversations.push(record.id);
                records.push({
                    id: record.id,
                    ...(record.owner === undefined ? {} : { owner: record.owner.conversationId }),
                });
            }

            cursor = page.next;
        } while (cursor !== undefined);

        // A conversation's creator task names its parent before any subagents document is read, so a cold archived
        // session's subagents stay with it.
        for (const { id, owner } of records) {
            if (owner !== undefined) {
                state.setParent(id, owner);
            }
        }

        // Every conversation's live run is read: a busy archived session still needs its run state.
        const warmRoots = new Set<ConversationId>();

        for (const { id } of records) {
            const live = await harness.snapshot(LiveDoc, id, context);

            if (live?.run !== undefined) {
                state.setBusy(id, true);
            }

            // A compaction that resumes asks the model too: it may wait for a limit.
            if ((live?.compactions?.length ?? 0) > 0) {
                state.setCompacting(id, true);
            }

            if (live?.run !== undefined || (live?.compactions?.length ?? 0) > 0) {
                warmRoots.add(state.rootOf(id));
            }
        }

        const coldRoots = new Set<ConversationId>();

        for (const { id } of records) {
            const root = state.rootOf(id);
            const meta = state.meta(root);

            if (meta?.archived === true && !warmRoots.has(root)) {
                coldRoots.add(root);
            }
        }

        const cold = new Set<ConversationId>();
        const coldMembers = new Map<ConversationId, ConversationId[]>();
        const unrecorded = new Map<ConversationId, Missing[]>();

        for (const { id } of records) {
            const catalogue = state.meta(id);

            if (catalogue !== undefined) {
                const activity = await harness.snapshot(SessionActivityDoc, id, context);

                state.setActivity(String(id), activity?.at ?? catalogue.updatedAt);
            }

            const root = state.rootOf(id);

            if (coldRoots.has(root)) {
                cold.add(id);
                const members = coldMembers.get(root) ?? [];

                members.push(id);
                coldMembers.set(root, members);

                continue;
            }

            const missing = await this.#loadConversationState(id, undefined, false);

            if (missing.length > 0) {
                unrecorded.set(id, missing);
            }
        }

        await this.#ctx.attribution.repair(unrecorded);

        for (const id of conversations) {
            if (this.#hydrated.has(id)) {
                const root = state.rootOf(id);

                if (!coldRoots.has(root)) {
                    this.#hydratedTrees.add(root);
                }
            }
        }

        const effective = (root: ConversationId) => {
            const meta = state.meta(root);

            return meta === undefined
                ? 0
                : Math.max(meta.updatedAt, state.activityOf(String(root)) ?? 0);
        };

        const roots = [...coldRoots].sort(
            (a, b) => effective(b) - effective(a) || Number(a) - Number(b),
        );
        const reconcile: ConversationId[] = [];

        for (const root of roots) {
            const members = (coldMembers.get(root) ?? []).sort((a, b) => Number(a) - Number(b));

            reconcile.push(root, ...members.filter((id) => id !== root));
        }

        return { conversations, cold, reconcile };
    }

    /**
     * Load the heavy documents of the session conversation `id` belongs to, once: when a room opens, or when a
     * request, a scheduled message, or an extension asks for a cold archived session.
     */
    async ensureLoaded(id: ConversationId): Promise<void> {
        const state = this.#ctx.state;
        const root = state.rootOf(id);
        const sessionRoot = !state.hasSession(root) ? id : root;

        if (this.#hydratedTrees.has(sessionRoot)) {
            return;
        }

        await this.#hydrateTree(sessionRoot);
    }

    /** Read one cold conversation's authors and recover who HADAL works for, for spend reconciliation. */
    async ensureAttribution(id: ConversationId): Promise<void> {
        const storage = this.#storage;

        if (storage === undefined) {
            return;
        }

        const state = this.#ctx.state;
        const harness = this.#ctx.harness();
        const root = state.rootOf(id);
        const unrecorded = new Map<ConversationId, Missing[]>();

        for (const each of new Set<ConversationId>([id, root])) {
            if ((await harness.conversation(each, context)) === undefined) {
                continue;
            }

            const missing = await this.#ctx.attribution.recover(
                storage,
                each,
                await harness.snapshot(AuthorsDoc, each, context),
            );

            if (missing.length > 0) {
                unrecorded.set(each, missing);
            }
        }

        await this.#ctx.attribution.repair(unrecorded);
    }

    /** A room read its documents for `id`: load the session's heavy state, reusing room documents already read. */
    async roomOpened(id: ConversationId, seed: RoomSeed): Promise<void> {
        const state = this.#ctx.state;
        const root = state.rootOf(id);
        const sessionRoot = !state.hasSession(root) ? id : root;

        if (this.#hydratedTrees.has(sessionRoot)) {
            return;
        }

        await this.#hydrateTree(sessionRoot, { id, seed });
    }

    async #hydrateTree(
        root: ConversationId,
        preloaded?: { id: ConversationId; seed: RoomSeed },
    ): Promise<void> {
        const existing = this.#hydratingTrees.get(root);

        if (existing !== undefined) {
            await existing;

            return;
        }

        const pending = (async () => {
            const visited = new Set<ConversationId>();

            const load = async (id: ConversationId): Promise<void> => {
                if (visited.has(id)) {
                    return;
                }

                visited.add(id);
                await this.#loadConversationState(
                    id,
                    preloaded?.id === id ? preloaded.seed : undefined,
                    true,
                );
                const children = Object.values(this.#ctx.state.subagentsOf(id)?.agents ?? {}).map(
                    (record) => record.conversationId,
                );

                for (const child of children) {
                    await load(child);
                }
            };

            await load(root);
            this.#hydratedTrees.add(root);
        })();

        this.#hydratingTrees.set(root, pending);
        void pending.then(
            () => this.#hydratingTrees.delete(root),
            () => this.#hydratingTrees.delete(root),
        );
        await pending;
    }

    /**
     * Read one conversation's heavy documents into memory: its agent, chat, authors, subagents, background commands,
     * and, for a session, its failure line. Returns the messages whose author a crash kept out of the authors document.
     */
    #loadConversationState(
        id: ConversationId,
        seed: RoomSeed | undefined,
        repair: boolean,
    ): Promise<Missing[]> {
        if (this.#hydrated.has(id)) {
            return Promise.resolve([]);
        }

        const existing = this.#hydrating.get(id);

        if (existing !== undefined) {
            return existing;
        }

        const pending = this.#readConversationState(id, seed, repair).then((missing) => {
            this.#hydrated.add(id);

            return missing;
        });

        this.#hydrating.set(id, pending);
        void pending.then(
            () => this.#hydrating.delete(id),
            () => this.#hydrating.delete(id),
        );

        return pending;
    }

    async #readConversationState(
        id: ConversationId,
        seed: RoomSeed | undefined,
        repair: boolean,
    ): Promise<Missing[]> {
        const storage = this.#storage;

        if (storage === undefined) {
            throw new Error("Storage is not open");
        }

        const state = this.#ctx.state;
        const harness = this.#ctx.harness();

        if ((await harness.conversation(id, context)) === undefined) {
            return [];
        }

        const catalogue = state.meta(id);
        let changed = false;

        if (catalogue !== undefined) {
            // The settled submission is what lasted. The failure line is written after it, so a crash can leave that
            // line missing or stale: this puts it back, or clears it when a run is still going.
            const failure = await this.#failureOf(storage, id, {
                run: state.isBusy(id) ? {} : undefined,
            });

            if (failure !== undefined) {
                changed ||= state.failureOf(id) !== failure;
                state.setFailure(id, failure);
            } else if (state.clearFailure(id)) {
                changed = true;
            }
        }

        const agent = await harness.snapshot(AgentDoc, id, context);

        if (agent === undefined) {
            state.clearAgent(id);
        } else {
            state.setAgent(id, agent as AgentState);
        }

        const chat = seed !== undefined ? seed.chat : await harness.snapshot(ChatDoc, id, context);

        if (state.noteChat(id, chat?.messages)) {
            changed = true;
        }

        const authors =
            seed !== undefined ? seed.authors : await harness.snapshot(AuthorsDoc, id, context);
        const missing = await this.#ctx.attribution.recover(storage, id, authors);

        if (missing.length > 0 && repair) {
            await this.#ctx.attribution.repair(new Map([[id, missing]]));
        }

        const subagents =
            seed !== undefined ? seed.subagents : await harness.snapshot(SubagentsDoc, id, context);

        state.noteSubagents(id, subagents as SubagentsValue | null | undefined);

        if (this.noteBackground(id, await harness.snapshot(BackgroundDoc, id, context))) {
            changed = true;
        }

        if (seed !== undefined) {
            changed = true;
        }

        if (changed && this.#ctx.hasClients()) {
            this.#ctx.scheduleSessions();
        }

        return missing;
    }

    /**
     * Count the commands a session runs in the background, starting ones too. While their extension is off no watch
     * settles a task whose process died, so only a task with a live process counts. True when the count changed.
     */
    noteBackground(
        id: ConversationId,
        doc: { items: Record<string, BackgroundTask> } | null | undefined,
    ): boolean {
        const watched = this.#ctx.background.running;
        const running = Object.values(doc?.items ?? {}).filter(
            (item) =>
                (item.status === "running" || item.status === "starting") &&
                (watched || this.#ctx.background.alive(id, item)),
        ).length;

        if (running === (this.#ctx.state.backgroundOf(id) ?? 0)) {
            return false;
        }

        this.#ctx.state.setBackgroundCount(id, running);

        return true;
    }

    /**
     * The failure line a session should show after a restart. A run still going clears a line a crash left behind. An
     * idle session takes the line of its run's newest settled input, which the run's own commit stored, and writes a line
     * that disagrees back. Undefined when there is nothing to show.
     */
    async #failureOf(
        storage: Storage,
        id: ConversationId,
        live: { run?: unknown } | null | undefined,
    ): Promise<string | undefined> {
        const harness = this.#ctx.harness();
        const stored = (await harness.snapshot(RunFailureDoc, id, context))?.text;

        if (live?.run !== undefined) {
            if (stored !== undefined) {
                this.storeRunFailure(id, undefined);
            }

            return undefined;
        }

        // The newest settled input is the last run's: submission ids grow with each commit. Notes and other writes
        // after it are skipped. A run that gave up leaves every one of its inputs unanswered, so that input still says so.
        let record: SubmissionRecord | undefined;
        let cursor: Cursor | undefined;

        do {
            const page = await storage.scanSubmissions(
                { conversationId: id, order: "descending" },
                64,
                cursor,
                context,
            );

            // A queued input, or one withdrawn from the queue, never joined a run. One a run gave up on may have no entry.
            record = page.items.find(
                (each) =>
                    each.type === "input" &&
                    (each.entry !== undefined ||
                        (each.status === "unanswered" && FAILED_RUN.has(each.reason))),
            );
            cursor = record === undefined ? page.next : undefined;
        } while (cursor !== undefined);

        const text =
            record?.status === "unanswered"
                ? failureText(record.status, record.reason, record.detail)
                : undefined;

        if (text !== stored) {
            this.storeRunFailure(id, text);
        }

        return text;
    }

    /** Keep or clear a session's failure line, so the next process still knows. A listener may not commit. */
    storeRunFailure(id: ConversationId, text: string | undefined): void {
        if (!this.#ctx.state.hasSession(id)) {
            return;
        }

        const harness = this.#ctx.harness();

        setImmediate(() => {
            harness
                .commit(async (tx) => {
                    const record = await tx.doc(RunFailureDoc, id);

                    if (text === undefined) {
                        delete record.text;
                    } else {
                        record.text = text;
                    }
                }, context)
                .catch((error: unknown) =>
                    this.#ctx.log(`run failure not stored: ${describe(error)}`),
                );
        });
    }
}
