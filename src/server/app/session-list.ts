/**
 * The session list, archived session pages, and subagents board rows: each row's live state (presence, model,
 * subagents, waits, and failure), derived from the conversation state and the services that know it. Pure helpers for
 * cursors and subagent states live here too, beside the rows that carry them.
 */
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import type { SessionMeta } from "../docs.ts";
import { type SealedPolicy, FolderLocks } from "../folder-lock.ts";
import type { ApprovalRequest, Approvals } from "../host.ts";
import type { LimitGate } from "../limit-gate.ts";
import { type Client, subagentView, type SubagentModel } from "../room.ts";
import type { ConversationState } from "./state.ts";

/** How many archived sessions one page of `GET /api/sessions?archived=1` carries by default and at most. */
export const ARCHIVE_PAGE_DEFAULT = 50;
export const ARCHIVE_PAGE_MAX = 100;

export type SessionRow = Omit<SessionMeta, "fromPi" | "linkedFrom"> & {
    id: number;
    linkedFrom?: SessionMeta["linkedFrom"];
    linkedOrigin?: true;
    busy: boolean;
    waiting: boolean;
    limited?: number;
    sealed?: true;
    sealedPolicy?: SealedPolicy["policy"];
    sealedPath?: string;
    endedAt?: number;
    failed?: true;
    failure?: string;
    failedAgents?: { name: string; conversationId: number; at: number }[];
    approval?: SessionAsk;
    model?: string;
    people?: { id: string; name: string }[];
    chatAt?: number;
    chatBy?: string;
    subagents?: Partial<Record<SubagentState, number>> & { dealt?: number };
    background?: number;
};

/** The session list a browser gets: active rows only, and how much archive there is for this person. */
export interface SessionListProjection {
    sessions: SessionRow[];
    archived: { count: number; newestAt: number | null };
}

/** One page of `GET /api/sessions?archived=1`: rows, the cursor after them, and the matched archive totals. */
export interface SessionArchivePage {
    sessions: SessionRow[];
    next: string | null;
    total: number;
    newestAt: number | null;
}

/** Where an archive page ended: the last row's effective `updatedAt` and its id. */
export interface SessionCursor {
    updatedAt: number;
    id: number;
}

/** An opaque archive cursor: base64url of `[updatedAt, id]`. */
export function encodeArchiveCursor(cursor: SessionCursor): string {
    return Buffer.from(JSON.stringify([cursor.updatedAt, cursor.id])).toString("base64url");
}

/** An archive cursor this server made, or undefined for a malformed one. */
export function decodeArchiveCursor(text: string): SessionCursor | undefined {
    if (!/^[A-Za-z0-9_-]{1,200}$/.test(text)) {
        return undefined;
    }

    let value: unknown;

    try {
        value = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
    } catch {
        return undefined;
    }

    if (!Array.isArray(value) || value.length !== 2) {
        return undefined;
    }

    const [updatedAt, id] = value as [unknown, unknown];

    if (
        typeof updatedAt !== "number" ||
        !Number.isFinite(updatedAt) ||
        typeof id !== "number" ||
        !Number.isSafeInteger(id) ||
        id < 0
    ) {
        return undefined;
    }

    return { updatedAt, id };
}

type SessionEntry = { key: string; id: number; meta: SessionMeta; updatedAt: number };

type SessionContext = {
    waiting: Set<string>;
    people: Map<string, Map<string, string>>;
    subagents: Map<string, SubagentEntry[]>;
    asks: Map<string, SessionAsk>;
    limited: Map<string, number>;
};

type SessionAsk = {
    id: string;
    conversationId: number;
    tool: string;
    subject: string;
    reason: string;
    requestedBy?: string;
    form?: true;
    at: number;
    count: number;
};

const ASK_SUBJECT = 200;
const ASK_REASON = 200;
const FAILED_AGENTS = 5;

/** One subagent on the subagents board: the subagents bar's view, the session it works in, and the call it waits on. */
export type SubagentEntry = ReturnType<typeof subagentView> & {
    id: number;
    waiting?: true;
    approval?: { tool: string; subject: string };
};

/** Where a subagent is. Waiting for an approval comes before working: it is working, held up. */
export type SubagentState = "waiting" | "working" | "failed" | "stopped" | "done";

export function subagentState(entry: SubagentEntry): SubagentState {
    if (entry.waiting === true) {
        return "waiting";
    }

    if (entry.busy) {
        return "working";
    }

    return entry.stopped === true ? "stopped" : entry.failed === true ? "failed" : "done";
}

/**
 * On the subagents board, a session's finished subagents (done, stopped, or failed and dealt with) past this many, the
 * oldest, are left out: the session list counts them, and the board says how many more there are. Those that work,
 * wait, failed with nobody dealing with it yet, or have a report on its way always show.
 */
const BOARD_FINISHED = 24;

/** A session's subagents as the board gets them: all but its oldest finished ones past `BOARD_FINISHED`. */
function forBoard(entries: readonly SubagentEntry[]): SubagentEntry[] {
    const finished = (entry: SubagentEntry) =>
        entry.reporting !== true &&
        (["done", "stopped"].includes(subagentState(entry)) ||
            (subagentState(entry) === "failed" && entry.dealt === true));
    const done = entries.filter(finished);

    if (done.length <= BOARD_FINISHED) {
        return [...entries];
    }

    const when = (entry: SubagentEntry) => entry.answeredAt ?? entry.askedAt ?? 0;
    const kept = new Set(done.sort((a, b) => when(b) - when(a)).slice(0, BOARD_FINISHED));

    return entries.filter((entry) => !finished(entry) || kept.has(entry));
}

/**
 * How many of a session's subagents are in each state, without the empty ones, and how many of those that failed a
 * person dealt with (`dealt`): the rest need someone. Undefined for none at all.
 */
function countSubagents(
    entries: readonly SubagentEntry[],
): (Partial<Record<SubagentState, number>> & { dealt?: number }) | undefined {
    if (entries.length === 0) {
        return undefined;
    }

    const counts: Partial<Record<SubagentState, number>> & { dealt?: number } = {};

    for (const entry of entries) {
        const state = subagentState(entry);

        counts[state] = (counts[state] ?? 0) + 1;

        if (state === "failed" && entry.dealt === true) {
            counts.dealt = (counts.dealt ?? 0) + 1;
        }
    }

    return counts;
}

function failedSubagents(
    entries: readonly SubagentEntry[],
): { name: string; conversationId: number; at: number }[] {
    return entries
        .filter((entry) => subagentState(entry) === "failed" && entry.dealt !== true)
        .sort((a, b) => (b.answeredAt ?? 0) - (a.answeredAt ?? 0))
        .slice(0, FAILED_AGENTS)
        .map((entry) => ({
            name: entry.name,
            conversationId: Number(entry.conversationId),
            at: entry.answeredAt ?? 0,
        }));
}

/** What the session views read and the app services they ask. */
export interface SessionListContext {
    state: ConversationState;
    approvals: Pick<Approvals, "all">;
    limits: Pick<LimitGate, "waits">;
    clients: ReadonlySet<Client>;
    folderLocks: Pick<FolderLocks, "guarding">;
    models(): ModelRuntime;
    home: string;
    canSee(user: User, id: ConversationId): boolean;
    sealedPolicy(id: ConversationId): SealedPolicy | undefined;
    ensureLoaded(id: ConversationId): Promise<void>;
}

export class SessionListView {
    readonly #ctx: SessionListContext;

    constructor(ctx: SessionListContext) {
        this.#ctx = ctx;
    }

    /** The session list, with who is in each session and its newest chat message. Scoped people see only theirs. */
    sessions(user?: User): SessionRow[] {
        const shared = this.#sessionContext();

        return this.#sessionEntries(user).map((entry) => this.#sessionRow(entry, user, shared));
    }

    /**
     * The session list for a browser: active rows only, with the archive count and its newest effective `updatedAt`.
     * Archived rows are not built here; `archivedPage` builds one page of them on request.
     */
    sessionList(user?: User): SessionListProjection {
        const shared = this.#sessionContext();
        const entries = this.#sessionEntries(user);
        const active = entries.filter((entry) => entry.meta.archived !== true);
        const archived = entries.filter((entry) => entry.meta.archived === true);

        return {
            sessions: active.map((entry) => this.#sessionRow(entry, user, shared)),
            archived: {
                count: archived.length,
                newestAt: archived[0]?.updatedAt ?? null,
            },
        };
    }

    /** One session's row for a browser opening it by address, when the list does not carry it. */
    sessionSummary(user: User, id: ConversationId): SessionRow | undefined {
        const key = String(id);
        const meta = this.#ctx.state.meta(key);

        if (
            meta === undefined ||
            meta.pip !== undefined ||
            (user.sessions !== undefined && !user.sessions.includes(key))
        ) {
            return undefined;
        }

        const entry: SessionEntry = {
            key,
            id: Number(key),
            meta,
            updatedAt: Math.max(meta.updatedAt, this.#ctx.state.activityOf(key) ?? 0),
        };

        return this.#sessionRow(entry, user, this.#sessionContext());
    }

    /**
     * One session's row after loading a cold archived session's room documents, for opening it by address. Access is
     * checked first, so an unseen session loads nothing.
     */
    async sessionSummaryLoaded(user: User, id: ConversationId): Promise<SessionRow | undefined> {
        const row = this.sessionSummary(user, id);

        if (row === undefined) {
            return undefined;
        }

        await this.#ctx.ensureLoaded(id);

        return this.sessionSummary(user, id) ?? row;
    }

    /** Whether a session's title, folder, or model matches a server search `needle` (already lower case). */
    matchesSessionQuery(
        session: { title?: string; cwd?: string; model?: string },
        needle: string,
    ): boolean {
        const cwd = session.cwd ?? "";
        const home = this.#ctx.home;
        const short =
            cwd === home || cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
        const text = `${session.title ?? ""} ${cwd} ${short} ${session.model ?? ""}`.toLowerCase();

        return text.includes(needle);
    }

    /**
     * One page of archived sessions the person can see, newest first by effective `updatedAt` then id. `before` is the
     * cursor after which the page continues; `q` filters title, folder, and model. Rows are built only for the slice.
     */
    archivedPage(
        user: User | undefined,
        options: { before?: SessionCursor; limit?: number; q?: string } = {},
    ): SessionArchivePage {
        const q = (options.q ?? "").trim().toLowerCase();
        const matched = this.#sessionEntries(user).filter(
            (entry) =>
                entry.meta.archived === true && (q === "" || this.#sessionMatchesQuery(entry, q)),
        );
        const before = options.before;
        const after =
            before === undefined
                ? matched
                : matched.filter(
                      (entry) =>
                          entry.updatedAt < before.updatedAt ||
                          (entry.updatedAt === before.updatedAt && entry.id > before.id),
                  );
        const limit = Math.min(
            Math.max(Math.trunc(options.limit ?? ARCHIVE_PAGE_DEFAULT), 1),
            ARCHIVE_PAGE_MAX,
        );
        const page = after.slice(0, limit);
        const last = page.at(-1);
        const shared = page.length === 0 ? undefined : this.#sessionContext();

        return {
            sessions: page.map((entry) => this.#sessionRow(entry, user, shared!)),
            next:
                after.length > page.length && last !== undefined
                    ? encodeArchiveCursor({ updatedAt: last.updatedAt, id: last.id })
                    : null,
            total: matched.length,
            newestAt: matched[0]?.updatedAt ?? null,
        };
    }

    /**
     * The model a subagent runs on, for its row in the subagents bar and on the board, and whether it is another model
     * than its parent's; none before its agent is known.
     */
    subagentModel(id: ConversationId): SubagentModel | undefined {
        const agent = this.#ctx.state.agentOf(id);
        const ref = agent?.model;

        if (ref === undefined) {
            return undefined;
        }

        const parent = this.#ctx.state.parentOf(id);
        const theirs = parent === undefined ? undefined : this.#ctx.state.agentOf(parent)?.model;

        return {
            name: this.#ctx.models().getModel(ref.provider, ref.modelId)?.name ?? ref.modelId,
            ...(agent?.thinkingLevel === undefined ? {} : { thinking: agent.thinkingLevel }),
            ...(theirs !== undefined &&
            (theirs.provider !== ref.provider || theirs.modelId !== ref.modelId)
                ? { other: true as const }
                : {}),
        };
    }

    /**
     * Every subagent in the sessions this person can see, for the subagents board, but a session's oldest finished ones
     * past `BOARD_FINISHED`. Archived sessions are left out, unless one of their subagents works or waits there.
     */
    subagents(user?: User): SubagentEntry[] {
        const all: SubagentEntry[] = [];

        for (const [id, list] of this.#subagentsBySession()) {
            if (user?.sessions !== undefined && !user.sessions.includes(id)) {
                continue;
            }

            if (this.#ctx.state.meta(id)?.archived === true && !list.some((entry) => entry.busy)) {
                continue;
            }

            all.push(...forBoard(list));
        }

        return all;
    }

    /** One catalogue entry with its effective sort time (the newer of its catalogue time and activity). */
    #sessionEntries(user?: User): SessionEntry[] {
        const state = this.#ctx.state;

        return Object.entries(state.sessions)
            .filter(
                ([id, meta]) =>
                    // Lantern is not a session people pick: it shows in its own panel (`pip.ts`).
                    meta.pip === undefined &&
                    (user?.sessions === undefined || user.sessions.includes(id)),
            )
            .map(([key, meta]) => ({
                key,
                id: Number(key),
                meta,
                updatedAt: Math.max(meta.updatedAt, state.activityOf(key) ?? 0),
            }))
            .sort((a, b) => b.updatedAt - a.updatedAt || a.id - b.id);
    }

    /** What the session rows share: live presence, subagents, asks, and provider-limit waits. */
    #sessionContext(): SessionContext {
        const state = this.#ctx.state;
        const waiting = new Set(
            this.#ctx.approvals
                .all()
                .map((approval) => String(state.rootOf(approval.conversationId))),
        );
        const people = new Map<string, Map<string, string>>();
        const subagents = this.#subagentsBySession();
        const asks = this.#oldestAsks();
        // The sessions in a wait for a provider's limit, their subagents' included: when the next request goes out.
        const limited = new Map<string, number>();

        for (const wait of this.#ctx.limits.waits()) {
            const session = String(state.rootOf(wait.conversationId as unknown as ConversationId));

            limited.set(session, Math.min(limited.get(session) ?? Infinity, wait.view.until));
        }

        for (const client of this.#ctx.clients) {
            if (client.conversationId === undefined) {
                continue;
            }

            const key = String(client.conversationId);
            const here = people.get(key) ?? new Map<string, string>();

            here.set(client.user.id, client.user.name);
            people.set(key, here);
        }

        return { waiting, people, subagents, asks, limited };
    }

    /** One session list row, with who is in it and its newest chat message. */
    #sessionRow(entry: SessionEntry, user: User | undefined, shared: SessionContext): SessionRow {
        const state = this.#ctx.state;
        const { key: id, meta, updatedAt } = entry;
        const number = entry.id as unknown as ConversationId;
        const model = state.agentOf(number)?.model;
        const busy = state.isBusy(number);
        const here = [...(shared.people.get(id) ?? new Map<string, string>())].map(
            ([userId, name]) => ({ id: userId, name }),
        );
        const chat = state.lastChat(id);
        const endedAt = state.endedAt(number);
        const counts = countSubagents(shared.subagents.get(id) ?? []);
        const background = state.backgroundOf(number);
        const failure = state.failureOf(number);
        const failedAgents = failedSubagents(shared.subagents.get(id) ?? []);
        const ask = shared.asks.get(id);
        const sealed = this.#ctx.folderLocks.guarding ? this.#ctx.sealedPolicy(number) : undefined;
        // Which of HADAL's sessions it continues is the owner's to know (the HADAL sessions sheet), not the list's.
        const { fromPi: _fromPi, linkedFrom, ...shown } = meta;
        // Linking does not share the origin: do not leak its id to someone who only sees the new chat.
        const origin = linkedFrom === undefined ? undefined : state.meta(linkedFrom.id);
        const visibleOrigin =
            origin !== undefined &&
            origin.pip === undefined &&
            (user === undefined ||
                this.#ctx.canSee(user, linkedFrom!.id as unknown as ConversationId));

        const linkage: { linkedFrom?: SessionMeta["linkedFrom"]; linkedOrigin?: true } =
            linkedFrom === undefined ? {} : visibleOrigin ? { linkedFrom } : { linkedOrigin: true };

        return {
            id: entry.id,
            ...shown,
            updatedAt,
            ...linkage,
            busy,
            waiting: shared.waiting.has(id),
            ...(shared.limited.has(id) ? { limited: shared.limited.get(id)! } : {}),
            ...(sealed === undefined
                ? {}
                : {
                      sealed: true as const,
                      sealedPolicy: sealed.policy,
                      ...(sealed.path === undefined ? {} : { sealedPath: sealed.path }),
                  }),
            ...(endedAt === undefined ? {} : { endedAt }),
            ...(failure === undefined ? {} : { failed: true, failure }),
            ...(failedAgents.length === 0 ? {} : { failedAgents }),
            ...(ask === undefined ? {} : { approval: ask }),
            ...(model === undefined ? {} : { model: model.modelId }),
            ...(here.length === 0 ? {} : { people: here }),
            ...(chat === undefined ? {} : { chatAt: chat.at, chatBy: chat.userId }),
            ...(counts === undefined ? {} : { subagents: counts }),
            ...(background === undefined ? {} : { background }),
        };
    }

    #oldestAsks(): Map<string, SessionAsk> {
        const asks = new Map<string, SessionAsk>();

        for (const request of this.#ctx.approvals.all()) {
            const session = String(this.#ctx.state.rootOf(request.conversationId));
            const kept = asks.get(session);

            if (kept !== undefined && kept.at <= request.createdAt) {
                kept.count++;

                continue;
            }

            asks.set(session, {
                id: request.id,
                conversationId: Number(request.conversationId),
                tool: request.tool,
                subject: request.subject.slice(0, ASK_SUBJECT),
                reason: request.reason.slice(0, ASK_REASON),
                ...(request.requestedBy === undefined ? {} : { requestedBy: request.requestedBy }),
                ...(request.form === undefined ? {} : { form: true as const }),
                at: request.createdAt,
                count: (kept?.count ?? 0) + 1,
            });
        }

        return asks;
    }

    /** Whether an archived session matches `q` on the server: title, folder, or model. */
    #sessionMatchesQuery(entry: SessionEntry, needle: string): boolean {
        return this.matchesSessionQuery(
            {
                title: entry.meta.title,
                cwd: entry.meta.cwd,
                model: this.#ctx.state.agentOf(entry.id as unknown as ConversationId)?.model
                    ?.modelId,
            },
            needle,
        );
    }

    /**
     * Every subagent, by the session it works in (its parent's, or the session its parent's chain started from), as the
     * subagents board shows it: the subagents bar's view, with the session and the call it waits on, if any.
     */
    #subagentsBySession(): Map<string, SubagentEntry[]> {
        const state = this.#ctx.state;
        const asks = new Map<ConversationId, ApprovalRequest>();

        for (const approval of this.#ctx.approvals.all()) {
            if (!asks.has(approval.conversationId)) {
                asks.set(approval.conversationId, approval);
            }
        }

        const sessions = new Map<string, SubagentEntry[]>();
        const limited = new Map(
            this.#ctx.limits.waits().map((wait) => [wait.conversationId, wait.view.until]),
        );

        for (const [parent, { agents, reporting }] of state.allSubagents()) {
            const session = String(state.rootOf(parent));

            if (!state.hasSession(session)) {
                continue;
            }

            const list = sessions.get(session) ?? [];

            for (const [name, record] of Object.entries(agents)) {
                const ask = asks.get(record.conversationId);

                list.push({
                    id: Number(session),
                    ...subagentView(
                        name,
                        record,
                        state.isBusy(record.conversationId),
                        reporting.has(name),
                        limited.get(Number(record.conversationId)),
                        this.subagentModel(record.conversationId),
                    ),
                    ...(ask === undefined
                        ? {}
                        : {
                              waiting: true,
                              approval: { tool: ask.tool, subject: ask.subject.slice(0, 200) },
                          }),
                });
            }

            sessions.set(session, list);
        }

        return sessions;
    }
}
