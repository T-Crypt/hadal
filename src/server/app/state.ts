/**
 * What the running server keeps in memory about conversations: the session catalogue and each session's activity,
 * loaded agent state, subagents, running and failed runs, background counts, and last chat message. The durable
 * documents in `docs.ts` stay the source of truth; startup recovery and the commit coordinator update this state,
 * and the session list, access checks, and profiles read it.
 */
import type { AgentState, ConversationId } from "@earendil-works/pi-durable";
import type { ChatMessage, SessionMeta, SubagentRecord } from "../docs.ts";
import { reportingOf } from "../room.ts";

/** A conversation's subagents document, as far as the app reads it. */
export type SubagentsValue = {
    agents?: Record<string, SubagentRecord>;
    outbox?: readonly { name: string }[];
    sending?: { reports: readonly { name: string }[] };
};

export type SubagentsOf = { agents: Record<string, SubagentRecord>; reporting: Set<string> };

type ChatMark = { at: number; userId: string };

export class ConversationState {
    #sessions: Record<string, SessionMeta> = {};
    readonly #activity = new Map<string, number>();
    readonly #failed = new Map<ConversationId, string>();
    readonly #endedAt = new Map<ConversationId, number>();
    readonly #lastChat = new Map<string, ChatMark>();
    readonly #background = new Map<ConversationId, number>();
    readonly #parents = new Map<ConversationId, ConversationId>();
    readonly #subagents = new Map<ConversationId, SubagentsOf>();
    readonly #agents = new Map<ConversationId, AgentState>();
    readonly #busy = new Set<ConversationId>();
    readonly #compacting = new Set<ConversationId>();

    get sessions(): Readonly<Record<string, SessionMeta>> {
        return this.#sessions;
    }

    /** Replace the session catalogue, returning the one before it for change events. */
    setSessions(items: Record<string, SessionMeta>): Record<string, SessionMeta> {
        const before = this.#sessions;

        this.#sessions = { ...items };

        return before;
    }

    meta(id: ConversationId | string | number): SessionMeta | undefined {
        return this.#sessions[String(id)];
    }

    hasSession(id: ConversationId | string | number): boolean {
        return this.#sessions[String(id)] !== undefined;
    }

    activityOf(key: string): number | undefined {
        return this.#activity.get(key);
    }

    setActivity(key: string, at: number): void {
        this.#activity.set(key, at);
    }

    clearActivity(key: string): boolean {
        return this.#activity.delete(key);
    }

    /** Drop activity for sessions no longer in the catalogue. */
    pruneActivity(): void {
        for (const key of this.#activity.keys()) {
            if (this.#sessions[key] === undefined) {
                this.#activity.delete(key);
            }
        }
    }

    failureOf(id: ConversationId): string | undefined {
        return this.#failed.get(id);
    }

    hasFailure(id: ConversationId): boolean {
        return this.#failed.has(id);
    }

    setFailure(id: ConversationId, text: string): void {
        this.#failed.set(id, text);
    }

    clearFailure(id: ConversationId): boolean {
        return this.#failed.delete(id);
    }

    endedAt(id: ConversationId): number | undefined {
        return this.#endedAt.get(id);
    }

    setEndedAt(id: ConversationId, at: number): void {
        this.#endedAt.set(id, at);
    }

    lastChat(key: string): ChatMark | undefined {
        return this.#lastChat.get(key);
    }

    setLastChat(key: string, value: ChatMark | undefined): void {
        if (value === undefined) {
            this.#lastChat.delete(key);
        } else {
            this.#lastChat.set(key, value);
        }
    }

    noteChat(id: ConversationId, messages: readonly ChatMessage[] | undefined): boolean {
        const last = messages?.findLast((message) => message.kind !== "event");
        const key = String(id);
        const before = this.#lastChat.get(key);

        if (last === undefined) {
            return this.#lastChat.delete(key);
        }

        if (before?.at === last.at && before.userId === last.userId) {
            return false;
        }

        this.#lastChat.set(key, { at: last.at, userId: last.userId });

        return true;
    }

    backgroundOf(id: ConversationId): number | undefined {
        return this.#background.get(id);
    }

    setBackgroundCount(id: ConversationId, running: number): void {
        if (running === 0) {
            this.#background.delete(id);
        } else {
            this.#background.set(id, running);
        }
    }

    parentOf(id: ConversationId): ConversationId | undefined {
        return this.#parents.get(id);
    }

    setParent(child: ConversationId, parent: ConversationId): void {
        this.#parents.set(child, parent);
    }

    /** The session a conversation belongs to: itself, or the session its subagent chain started from. */
    rootOf(id: ConversationId): ConversationId {
        let current = id;

        for (let depth = 0; depth < 32; depth++) {
            const parent = this.#parents.get(current);

            if (parent === undefined) {
                return current;
            }

            current = parent;
        }

        return current;
    }

    noteSubagents(id: ConversationId, doc: SubagentsValue | null | undefined): void {
        const agents = doc?.agents ?? {};

        for (const record of Object.values(agents)) {
            this.#parents.set(record.conversationId, id);
        }

        if (Object.keys(agents).length === 0) {
            this.#subagents.delete(id);
        } else {
            this.#subagents.set(id, { agents: { ...agents }, reporting: reportingOf(doc) });
        }
    }

    subagentsOf(id: ConversationId): SubagentsOf | undefined {
        return this.#subagents.get(id);
    }

    allSubagents(): ReadonlyMap<ConversationId, SubagentsOf> {
        return this.#subagents;
    }

    agentOf(id: ConversationId): AgentState | undefined {
        return this.#agents.get(id);
    }

    setAgent(id: ConversationId, agent: AgentState): void {
        this.#agents.set(id, agent);
    }

    clearAgent(id: ConversationId): void {
        this.#agents.delete(id);
    }

    agentIds(): ConversationId[] {
        return [...this.#agents.keys()];
    }

    isBusy(id: ConversationId): boolean {
        return this.#busy.has(id);
    }

    setBusy(id: ConversationId, busy: boolean): void {
        if (busy) {
            this.#busy.add(id);
        } else {
            this.#busy.delete(id);
        }
    }

    busyIds(): ConversationId[] {
        return [...this.#busy];
    }

    setCompacting(id: ConversationId, compacting: boolean): void {
        if (compacting) {
            this.#compacting.add(id);
        } else {
            this.#compacting.delete(id);
        }
    }

    compactingIds(): ConversationId[] {
        return [...this.#compacting];
    }

    /** Every conversation with loaded state or a catalogue entry, for sealing and folder-lock checks. */
    conversationIds(): ConversationId[] {
        return [
            ...new Set([
                ...this.#agents.keys(),
                ...Object.keys(this.#sessions).map((key) => Number(key) as ConversationId),
            ]),
        ];
    }
}
