/**
 * The run ledger service: a small SQLite store at `<dataDir>/ledger.sqlite`, fed by a non-blocking write queue and
 * read through a stable summary/error/proposal API. Recording failures are logged and counted, never thrown into a
 * session's path. The ledger keeps no prompt text or tool output: only redacted error signatures, outcomes, counters,
 * and deterministic or owner-approved proposals.
 */
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type ConversationId, UsageDoc, type UsageState } from "@earendil-works/pi-durable";
import type { HadalApp } from "../app.ts";
import { HttpError } from "../errors.ts";
import type { ApprovalRequest } from "../host.ts";
import {
    classifyErrorKind,
    classifyTaskKind,
    errorSignature,
    privateSignature,
    redact,
} from "./privacy.ts";
import {
    type ModelReviewOptions,
    type ModelReviewResult,
    probeEngineIdle,
    type ReviewOptions,
    type ReviewResult,
    runDeterministicReview,
    runModelReview,
} from "./review.ts";
import {
    type LedgerErrorGroup,
    LedgerStore,
    type LedgerSummary,
    type LedgerWeeklyReport,
} from "./store.ts";
import {
    DEFAULT_BOUNDS,
    type LedgerBounds,
    type LedgerEvent,
    type ProposalStatus,
    type ProposalView,
    type RunOutcome,
} from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type LedgerOptions = {
    /** The app this ledger belongs to; standalone CLIs and tests omit it. */
    app?: HadalApp;
    dataDir?: string;
    file?: string;
    now?: () => number;
    log?: (line: string) => void;
    bounds?: Partial<LedgerBounds>;
    /** Delay before queued rows are flushed; tests can set 0 or call flush directly. */
    flushDelayMs?: number;
    batchSize?: number;
    maxQueue?: number;
    maxFlushAttempts?: number;
    /** How often a successful flush also runs bounded retention; 0 prunes on every flush. */
    pruneIntervalMs?: number;
};

export type LedgerFlushResult = {
    written: number;
    remaining: number;
    failed: number;
    dropped: number;
};

export type LedgerToolCallInput = {
    conversationId: number;
    taskId: string;
    callId: string;
    tool: string;
    isError: boolean;
    diagnostics?: readonly { severity?: string; code?: string; message?: string }[];
    outputText?: string;
    now?: number;
};

export type LedgerHealth = {
    ok: boolean;
    open: boolean;
    schemaVersion: number;
    file: string;
    bytes: number;
    bounds: LedgerBounds;
    rows: { runs: number; toolEvents: number; recalls: number; proposals: number; changes: number };
    pendingProposals: number;
    failedWrites: number;
    droppedWrites: number;
    queue: {
        pending: number;
        attempts: number;
        lastFlushAt: number | null;
        lastError: string | null;
    };
    process: {
        pid: number;
        node: string;
        uptimeSeconds: number;
        rssBytes: number;
        activeResources: number;
    };
    notes: string[];
};

type ModelRefLike = { provider: string; modelId: string };

type UsageNumbers = {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
};

type ActiveRun = {
    conversationId: number;
    runId: string;
    startedAt: number;
    model: ModelRefLike | undefined;
    profile: string | null;
    tools: Set<string>;
    approvals: { needed: boolean; decisions: ("allow" | "deny")[] };
    usageStart: Promise<UsageNumbers | undefined>;
};

function emptyUsage(): UsageNumbers {
    return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

function usageTotals(usage: UsageState | undefined): UsageNumbers {
    const totals = emptyUsage();

    for (const bucket of [usage?.models ?? {}, usage?.tools ?? {}]) {
        for (const value of Object.values(bucket)) {
            const used = value as {
                input?: number;
                output?: number;
                cacheRead?: number;
                cacheWrite?: number;
                cost?: { total?: number };
            };

            totals.input += used.input ?? 0;
            totals.output += used.output ?? 0;
            totals.cacheRead += used.cacheRead ?? 0;
            totals.cacheWrite += used.cacheWrite ?? 0;
            totals.cost += used.cost?.total ?? 0;
        }
    }

    return totals;
}

function usageDelta(start: UsageNumbers | undefined, end: UsageNumbers | undefined): UsageNumbers {
    if (start === undefined || end === undefined) {
        return emptyUsage();
    }

    return {
        input: Math.max(0, end.input - start.input),
        output: Math.max(0, end.output - start.output),
        cacheRead: Math.max(0, end.cacheRead - start.cacheRead),
        cacheWrite: Math.max(0, end.cacheWrite - start.cacheWrite),
        cost: Math.max(0, end.cost - start.cost),
    };
}

function safeToolName(name: string): string {
    const cleaned = name
        .replace(/[\s\p{Cc}]+/gu, " ")
        .trim()
        .slice(0, 64);

    return cleaned === "" ? "unknown" : cleaned;
}

function errorTextOf(input: {
    diagnostics?: readonly { severity?: string; code?: string; message?: string }[];
    outputText?: string;
    code?: string;
}): string {
    const output = input.outputText?.trim();

    if (output !== undefined && output !== "") {
        return output.slice(0, 1000);
    }

    const messages = (input.diagnostics ?? [])
        .map((diagnostic) => diagnostic.message)
        .filter((message): message is string => typeof message === "string" && message !== "");

    if (messages.length > 0) {
        return messages.join("\n").slice(0, 1000);
    }

    return input.code ?? "unknown";
}

function diagnosticCode(
    diagnostics?: readonly { severity?: string; code?: string; message?: string }[],
): string | undefined {
    return (
        diagnostics?.find(
            (diagnostic) => diagnostic.severity === "error" && typeof diagnostic.code === "string",
        )?.code ?? diagnostics?.find((diagnostic) => typeof diagnostic.code === "string")?.code
    );
}

/** The ledger service the app owns and extension modules use through `host.ledger`. */
export class Ledger {
    readonly #app: HadalApp | undefined;
    readonly #options: LedgerOptions;
    readonly #now: () => number;
    readonly #log: (line: string) => void;
    #store: LedgerStore | undefined;
    #openError: string | null = null;
    #loggedOpenError = false;
    #closed = false;
    #bounds: LedgerBounds;
    readonly #queue: LedgerEvent[] = [];
    readonly #active = new Map<number, ActiveRun>();
    readonly #latestFailure = new Map<string, { eventKey: string; signature: string }>();
    readonly #pendingJobs = new Set<Promise<unknown>>();
    #timer: NodeJS.Timeout | undefined;
    #flushing: Promise<LedgerFlushResult> | undefined;
    #attempts = 0;
    #failedWrites = 0;
    #droppedWrites = 0;
    #lastFlushAt: number | null = null;
    #lastError: string | null = null;
    #lastPruneAt = 0;
    #runCounter = 0;

    constructor(options: LedgerOptions = {}) {
        this.#options = options;
        this.#app = options.app;
        this.#now = options.now ?? (() => this.#app?.now?.() ?? Date.now());
        this.#log = options.log ?? ((line) => this.#app?.log?.(line) ?? undefined);
        this.#bounds = { ...DEFAULT_BOUNDS, ...(options.bounds ?? {}) };
    }

    get file(): string {
        if (this.#options.file !== undefined) {
            return this.#options.file;
        }

        const dir = this.#options.dataDir ?? this.#app?.dataDir ?? join(homedir(), ".hadal");

        return join(dir, "ledger.sqlite");
    }

    get bounds(): LedgerBounds {
        return { ...this.#bounds };
    }

    /** Update the retention/size bounds and row caps; applies on the next prune. */
    configure(partial: { bounds?: Partial<LedgerBounds> }): void {
        if (partial.bounds !== undefined) {
            this.#bounds = { ...this.#bounds, ...partial.bounds };
            this.#store?.setBounds(this.#bounds);
        }
    }

    // ─── Store lifecycle ──────────────────────────────────────────────────

    #ensureStore(): LedgerStore | undefined {
        if (this.#store !== undefined) {
            return this.#store;
        }

        if (this.#closed) {
            return undefined;
        }

        try {
            this.#store = new LedgerStore(this.file, { bounds: this.#bounds });
            this.#lastPruneAt = this.#now();
            this.#openError = null;
            this.#loggedOpenError = false;

            return this.#store;
        } catch (error) {
            this.#openError = redact(error instanceof Error ? error.message : String(error));
            this.#lastError = this.#openError;

            if (!this.#loggedOpenError) {
                this.#loggedOpenError = true;
                this.#log(`Run ledger is unavailable: ${this.#openError}`);
            }

            return undefined;
        }
    }

    #requireStore(): LedgerStore {
        const store = this.#ensureStore();

        if (store === undefined) {
            throw new HttpError(
                503,
                `The run ledger cannot be opened: ${this.#openError ?? this.#lastError ?? "unknown error"}`,
            );
        }

        return store;
    }

    #tryStore(): LedgerStore | undefined {
        return this.#ensureStore();
    }

    // ─── Recording ────────────────────────────────────────────────────────

    #audience(conversationId: number): {
        sessionId: number | null;
        audience: "session" | "private";
        private: boolean;
    } {
        if (this.#app === undefined) {
            return { sessionId: conversationId, audience: "session", private: false };
        }

        try {
            const id = conversationId as ConversationId;
            const root = this.#app.rootOf(id);
            const meta = this.#app.sessionMeta(root);
            const lantern = meta?.pip !== undefined || this.#app.pip?.ownerOf?.(id) !== undefined;

            return lantern
                ? { sessionId: null, audience: "private", private: true }
                : { sessionId: Number(root), audience: "session", private: false };
        } catch {
            return { sessionId: conversationId, audience: "session", private: false };
        }
    }

    #profileName(model: ModelRefLike | undefined): string | null {
        if (model === undefined || this.#app === undefined) {
            return null;
        }

        try {
            return this.#app.profileFor(`${model.provider}/${model.modelId}`).name ?? null;
        } catch {
            return null;
        }
    }

    #usageSnapshot(conversationId: number): Promise<UsageNumbers | undefined> {
        const app = this.#app;
        let harness: HadalApp["harness"] | undefined;

        try {
            harness = app?.harness;
        } catch {
            harness = undefined;
        }

        if (harness === undefined) {
            return Promise.resolve(undefined);
        }

        return harness
            .snapshot(UsageDoc, conversationId as ConversationId, BACKGROUND_CONTEXT)
            .then((usage) => usageTotals(usage))
            .catch(() => undefined);
    }

    /** Remember a run's start: model, profile, tool mix, approvals, and the usage baseline. */
    runStarted(conversationId: number, runId?: string | number, model?: ModelRefLike): void {
        if (this.#closed) {
            return;
        }

        const now = this.#now();
        const id = runId === undefined ? undefined : String(runId);
        const runKey =
            id ?? `run-${String(conversationId)}-${String(now)}-${String(++this.#runCounter)}`;

        this.#active.set(conversationId, {
            conversationId,
            runId: runKey,
            startedAt: now,
            model:
                model === undefined
                    ? undefined
                    : { provider: model.provider, modelId: model.modelId },
            profile: this.#profileName(model),
            tools: new Set(),
            approvals: { needed: false, decisions: [] },
            usageStart: this.#usageSnapshot(conversationId),
        });
    }

    /** Finish a run: compute duration, usage delta, task kind, and signature, then queue the row. */
    runEnded(conversationId: number, outcome: RunOutcome, failure?: string): void {
        if (this.#closed) {
            return;
        }

        const now = this.#now();
        const active = this.#active.get(conversationId) ?? {
            conversationId,
            runId: `run-${String(conversationId)}-${String(now)}-${String(++this.#runCounter)}`,
            startedAt: now,
            model: undefined,
            profile: null,
            tools: new Set<string>(),
            approvals: { needed: false, decisions: [] as ("allow" | "deny")[] },
            usageStart: Promise.resolve(undefined),
        };

        this.#active.delete(conversationId);
        this.#track(this.#finishRun(active, outcome, failure, now));
    }

    async #finishRun(
        active: ActiveRun,
        outcome: RunOutcome,
        failure: string | undefined,
        endedAt: number,
    ): Promise<void> {
        let model = active.model;
        let profile = active.profile;

        if ((model === undefined || profile === null) && this.#app !== undefined) {
            try {
                const state = await this.#app.agentState(active.conversationId as ConversationId);

                if (state?.model !== undefined) {
                    model = model ?? state.model;
                    profile = profile ?? this.#profileName(state.model);
                }
            } catch {
                // A conversation that is gone keeps whatever the start recorded.
            }
        }

        const startUsage = await active.usageStart.catch(() => undefined);
        const endUsage = await this.#usageSnapshot(active.conversationId);
        const used = usageDelta(startUsage, endUsage);
        const audience = this.#audience(active.conversationId);
        let signature: string | null = null;
        let kind: string | null = null;

        if (outcome === "failed" && typeof failure === "string" && failure.trim() !== "") {
            const normalized = errorSignature(failure);

            signature = audience.private
                ? privateSignature(normalized.signature)
                : normalized.signature;
            kind = normalized.kind;
        }

        const decisions = active.approvals.decisions;
        const approvalDecision = decisions.includes("deny")
            ? "deny"
            : decisions.includes("allow")
              ? "allow"
              : null;

        this.#enqueue({
            type: "run",
            row: {
                runId: active.runId,
                sessionId: audience.sessionId,
                audience: audience.audience,
                model: model === undefined ? null : `${model.provider}/${model.modelId}`,
                provider: model?.provider ?? null,
                profile,
                taskKind: classifyTaskKind(active.tools),
                outcome,
                startedAt: active.startedAt,
                endedAt,
                durationMs: Math.max(0, endedAt - active.startedAt),
                inputTokens: used.input,
                outputTokens: used.output,
                cacheReadTokens: used.cacheRead,
                cacheWriteTokens: used.cacheWrite,
                cost: used.cost,
                errorSignature: signature,
                errorKind: kind,
                approvalNeeded: active.approvals.needed,
                approvalDecision,
            },
        });
    }

    /** Record a tool call's outcome, its failure signature, and any retry/fix relation. */
    recordToolCall(input: LedgerToolCallInput): {
        recorded: boolean;
        eventKey?: string;
        signature?: string;
        kind?: string;
        privateSignature?: boolean;
    } {
        if (this.#closed) {
            return { recorded: false };
        }

        const now = input.now ?? this.#now();
        const tool = safeToolName(input.tool);
        const audience = this.#audience(input.conversationId);
        const eventKey = `${input.taskId}:${input.callId}`;
        const key = `${String(input.conversationId)}\u0000${tool}`;
        const active = this.#active.get(input.conversationId);

        active?.tools.add(tool);

        if (!input.isError) {
            const previous =
                this.#latestFailure.get(key) ??
                (audience.sessionId === null
                    ? undefined
                    : this.#tryStore()?.latestFailureFor(audience.sessionId, tool));

            if (previous === undefined) {
                return { recorded: false };
            }

            this.#latestFailure.delete(key);
            this.#enqueue({
                type: "tool",
                row: {
                    eventKey,
                    runId: active?.runId ?? null,
                    sessionId: audience.sessionId,
                    audience: audience.audience,
                    tool,
                    outcome: "ok",
                    errorSignature: null,
                    errorKind: null,
                    repaired: false,
                    retryOf: null,
                    fixFor: previous.eventKey,
                    approvalId: null,
                    approvalNeeded: false,
                    approvalDecision: null,
                    createdAt: now,
                },
            });

            return { recorded: true, eventKey };
        }

        const code = diagnosticCode(input.diagnostics);
        const outcome =
            code === "interrupted" || code === "restart_limit"
                ? "interrupted"
                : code === "aborted"
                  ? "interrupted"
                  : code === "blocked"
                    ? "blocked"
                    : "error";
        const rawText = errorTextOf({
            diagnostics: input.diagnostics,
            outputText: input.outputText,
            code,
        });
        const normalized = errorSignature(rawText);
        const fromCode = code === undefined ? "unknown" : classifyErrorKind("", code);
        const kind = fromCode === "unknown" ? normalized.kind : fromCode;
        const storedSignature = audience.private
            ? privateSignature(normalized.signature)
            : normalized.signature;
        const previous =
            this.#latestFailure.get(key) ??
            (audience.sessionId === null
                ? undefined
                : this.#tryStore()?.latestFailureFor(audience.sessionId, tool));
        const retryOf = previous?.eventKey ?? null;

        this.#latestFailure.set(key, { eventKey, signature: storedSignature });
        this.#enqueue({
            type: "tool",
            row: {
                eventKey,
                runId: active?.runId ?? null,
                sessionId: audience.sessionId,
                audience: audience.audience,
                tool,
                outcome,
                errorSignature: storedSignature,
                errorKind: kind,
                repaired: false,
                retryOf,
                fixFor: null,
                approvalId: null,
                approvalNeeded: false,
                approvalDecision: null,
                createdAt: now,
            },
        });

        return {
            recorded: true,
            eventKey,
            signature: storedSignature,
            kind,
            privateSignature: audience.private,
        };
    }

    /** Record that tool-repair changed a call's arguments before validation. */
    recordRepair(input: {
        conversationId: number;
        taskId: string;
        callId: string;
        tool: string;
        now?: number;
    }): void {
        if (this.#closed) {
            return;
        }

        const now = input.now ?? this.#now();
        const audience = this.#audience(input.conversationId);
        const tool = safeToolName(input.tool);
        const active = this.#active.get(input.conversationId);

        active?.tools.add(tool);
        this.#enqueue({
            type: "tool",
            row: {
                eventKey: `${input.taskId}:${input.callId}:repair`,
                runId: active?.runId ?? null,
                sessionId: audience.sessionId,
                audience: audience.audience,
                tool,
                outcome: "repaired",
                errorSignature: null,
                errorKind: null,
                repaired: true,
                retryOf: null,
                fixFor: null,
                approvalId: null,
                approvalNeeded: false,
                approvalDecision: null,
                createdAt: now,
            },
        });
    }

    /** Record that a call needs a person's approval; the decision updates the same row later. */
    approvalRequested(request: ApprovalRequest): void {
        if (this.#closed) {
            return;
        }

        const now = this.#now();
        const audience = this.#audience(Number(request.conversationId));
        const tool = safeToolName(request.tool);
        const active = this.#active.get(Number(request.conversationId));

        if (active !== undefined) {
            active.approvals.needed = true;
        }

        this.#enqueue({
            type: "tool",
            row: {
                eventKey: `approval:${request.id}`,
                runId: active?.runId ?? null,
                sessionId: audience.sessionId,
                audience: audience.audience,
                tool,
                outcome: "approval",
                errorSignature: null,
                errorKind: null,
                repaired: false,
                retryOf: null,
                fixFor: null,
                approvalId: request.id,
                approvalNeeded: true,
                approvalDecision: null,
                createdAt: now,
            },
        });
    }

    approvalDecided(request: ApprovalRequest, allow: boolean): void {
        if (this.#closed) {
            return;
        }

        const now = this.#now();
        const audience = this.#audience(Number(request.conversationId));
        const active = this.#active.get(Number(request.conversationId));
        const decision = allow ? "allow" : "deny";

        active?.approvals.decisions.push(decision);
        this.#enqueue({
            type: "tool",
            row: {
                eventKey: `approval:${request.id}`,
                runId: active?.runId ?? null,
                sessionId: audience.sessionId,
                audience: audience.audience,
                tool: safeToolName(request.tool),
                outcome: "approval",
                errorSignature: null,
                errorKind: null,
                repaired: false,
                retryOf: null,
                fixFor: null,
                approvalId: request.id,
                approvalNeeded: true,
                approvalDecision: decision,
                createdAt: now,
            },
        });
    }

    /** Query a hint for a tool error; records the recall attempt and returns a hint only when a fix is known. */
    recallHint(input: {
        tool: string;
        signature: string;
        conversationId?: number;
        source?: "hint" | "query";
    }): string | undefined {
        if (this.#closed) {
            return undefined;
        }

        const store = this.#tryStore();
        const fixes = store?.fixesFor(input.tool, input.signature) ?? 0;
        const hit = fixes > 0;
        const audience =
            input.conversationId === undefined
                ? { sessionId: null, audience: "session" as const }
                : this.#audience(input.conversationId);

        this.#enqueue({
            type: "recall",
            row: {
                eventKey: null,
                sessionId: audience.sessionId,
                audience: audience.audience,
                signature: input.signature,
                tool: input.tool,
                hit,
                source: input.source ?? "hint",
                createdAt: this.#now(),
            },
        });

        if (!hit) {
            return undefined;
        }

        return `Ledger: ${input.tool} failed this way before and a later retry succeeded. Check the failure, then retry with corrected input.`;
    }

    // ─── Queue and flush ──────────────────────────────────────────────────

    #enqueue(event: LedgerEvent): void {
        if (this.#closed) {
            return;
        }

        const maxQueue = this.#options.maxQueue ?? 10_000;

        if (this.#queue.length >= maxQueue) {
            this.#queue.shift();
            this.#droppedWrites++;
        }

        this.#queue.push(event);
        this.#schedule();
    }

    #schedule(delay = this.#options.flushDelayMs ?? 100): void {
        if (this.#timer !== undefined || this.#closed) {
            return;
        }

        const wait = this.#attempts > 0 ? Math.min(5000, delay * 2 ** this.#attempts) : delay;

        this.#timer = setTimeout(() => {
            this.#timer = undefined;
            void this.flush();
        }, wait);
        this.#timer.unref();
    }

    #track<T>(promise: Promise<T>): Promise<T> {
        const tracked = promise.catch((error: unknown) => {
            this.#failedWrites++;
            this.#lastError = redact(error instanceof Error ? error.message : String(error));

            return undefined as T;
        });

        this.#pendingJobs.add(tracked);
        void tracked.finally(() => this.#pendingJobs.delete(tracked));

        return tracked;
    }

    /** Flush queued rows and pending finish jobs. Never throws; failures are counted and retried. */
    async flush(): Promise<LedgerFlushResult> {
        if (this.#flushing !== undefined) {
            await this.#flushing;
        }

        const started = this.#flushOnce();

        this.#flushing = started;

        try {
            return await started;
        } finally {
            if (this.#flushing === started) {
                this.#flushing = undefined;
            }
        }
    }

    async #flushOnce(): Promise<LedgerFlushResult> {
        for (let turns = 0; turns < 5 && this.#pendingJobs.size > 0; turns++) {
            await Promise.allSettled([...this.#pendingJobs]);
        }

        let written = 0;
        let dropped = 0;
        let lastStore: LedgerStore | undefined;

        while (this.#queue.length > 0) {
            const store = this.#ensureStore();

            lastStore = store;

            if (store === undefined) {
                this.#failedWrites++;
                this.#attempts++;
                const maxAttempts = this.#options.maxFlushAttempts ?? 3;

                if (this.#attempts >= maxAttempts) {
                    dropped += this.#queue.length;
                    this.#droppedWrites += this.#queue.length;
                    this.#queue.length = 0;
                    this.#attempts = 0;
                } else {
                    this.#schedule(this.#options.flushDelayMs ?? 100);
                }

                break;
            }

            const batchSize = Math.max(1, this.#options.batchSize ?? 200);
            const batch = this.#queue.splice(0, batchSize);

            try {
                written += store.applyBatch(batch);
                this.#attempts = 0;
                this.#lastFlushAt = this.#now();
            } catch (error) {
                this.#failedWrites++;
                this.#lastError = redact(error instanceof Error ? error.message : String(error));
                this.#attempts++;
                const maxAttempts = this.#options.maxFlushAttempts ?? 3;

                if (this.#attempts >= maxAttempts) {
                    dropped += batch.length;
                    this.#droppedWrites += batch.length;
                    this.#attempts = 0;
                } else {
                    this.#queue.unshift(...batch);
                    this.#schedule(this.#options.flushDelayMs ?? 100);
                    break;
                }
            }
        }

        if (this.#queue.length > 0 && this.#timer === undefined) {
            this.#schedule();
        }

        if (written > 0) {
            const interval = this.#options.pruneIntervalMs ?? 60_000;
            const now = this.#now();

            if (interval === 0 || now - this.#lastPruneAt >= interval) {
                try {
                    lastStore?.prune(now, this.#bounds);
                    this.#lastPruneAt = now;
                } catch (error) {
                    this.#failedWrites++;
                    this.#lastError = redact(
                        error instanceof Error ? error.message : String(error),
                    );
                }
            }
        }

        return {
            written,
            remaining: this.#queue.length,
            failed: this.#failedWrites,
            dropped: this.#droppedWrites,
        };
    }

    prune(): { deleted: number; bytes: number } | undefined {
        const store = this.#tryStore();

        if (store === undefined) {
            this.#failedWrites++;

            return undefined;
        }

        try {
            const result = store.prune(this.#now(), this.#bounds);

            this.#lastPruneAt = this.#now();

            return result;
        } catch (error) {
            this.#failedWrites++;
            this.#lastError = redact(error instanceof Error ? error.message : String(error));

            return undefined;
        }
    }

    /** Flush, prune, and close the store. Idempotent. */
    async close(): Promise<void> {
        if (this.#closed) {
            await this.#flushing?.catch(() => undefined);

            return;
        }

        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }

        try {
            await this.flush();
            this.#store?.prune(this.#now(), this.#bounds);
        } catch {
            // Closing must not fail the server.
        }

        if (this.#timer !== undefined) {
            clearTimeout(this.#timer);
            this.#timer = undefined;
        }

        this.#closed = true;

        try {
            this.#store?.close();
        } catch {
            // Already closed.
        }

        this.#store = undefined;
    }

    // ─── Queries ──────────────────────────────────────────────────────────

    summary(options: { since?: number; now?: number; top?: number } = {}): LedgerSummary {
        return this.#requireStore().summary(options);
    }

    errors(options: { since?: number; limit?: number } = {}): {
        schemaVersion: number;
        errors: LedgerErrorGroup[];
    } {
        const store = this.#requireStore();

        return {
            schemaVersion: store.schemaVersion(),
            errors: store.errorGroups({
                ...(options.since === undefined ? {} : { since: options.since }),
                ...(options.limit === undefined ? {} : { limit: options.limit }),
            }),
        };
    }

    proposals(status?: ProposalStatus): ProposalView[] {
        return this.#requireStore().proposals(status);
    }

    notes(): { approved: ProposalView[]; changes: ReturnType<LedgerStore["changes"]> } {
        const store = this.#requireStore();

        return { approved: store.proposals("approved"), changes: store.changes() };
    }

    weekly(options: { now?: number; windowDays?: number } = {}): LedgerWeeklyReport {
        return this.#requireStore().weekly(options.now ?? this.#now(), options.windowDays ?? 7);
    }

    /** Owner-only approval. Applies a memory lesson through Memory; profile/skill notes stay recorded notes. */
    async approveProposal(
        id: string,
        user: { id: string; name: string },
    ): Promise<{
        proposal: ProposalView;
        applied: Record<string, unknown>;
    }> {
        const store = this.#requireStore();

        this.#requireOwner(user.id);
        const proposal = store.proposal(id);

        if (proposal === undefined) {
            throw new HttpError(404, `There is no ledger proposal ${id}.`);
        }

        if (proposal.status === "approved") {
            return {
                proposal,
                applied: proposal.applyResult ?? {},
            };
        }

        if (proposal.status === "rejected") {
            throw new HttpError(409, `Ledger proposal ${id} was already rejected.`);
        }

        let applied: Record<string, unknown>;

        if (proposal.kind === "memory_lesson") {
            const memory = this.#app?.memory;

            if (memory === undefined || typeof memory.applyProposal !== "function") {
                throw new HttpError(503, "Memory is not available to apply this ledger proposal.");
            }

            const lesson = await memory.applyProposal(
                proposal.body,
                user.id,
                `ledger:${proposal.id}`,
            );

            applied = {
                lessonId: lesson.id,
                scope: lesson.project === undefined ? "everywhere" : "project",
            };
        } else {
            // Profile and skill notes are never written to profile files or prompts automatically.
            applied = {
                recorded: true,
                kind: proposal.kind,
                target: proposal.target,
            };
        }

        return {
            proposal: store.approveProposal(id, user.id, this.#now(), applied),
            applied,
        };
    }

    rejectProposal(id: string, user: { id: string; name: string }): { proposal: ProposalView } {
        const store = this.#requireStore();

        this.#requireOwner(user.id);
        const proposal = store.proposal(id);

        if (proposal === undefined) {
            throw new HttpError(404, `There is no ledger proposal ${id}.`);
        }

        if (proposal.status === "approved") {
            throw new HttpError(409, `Ledger proposal ${id} was already approved.`);
        }

        return { proposal: store.rejectProposal(id, user.id, this.#now()) };
    }

    #requireOwner(userId: string): void {
        if (this.#app === undefined) {
            return;
        }

        if (this.#app.config.userById(userId)?.role !== "owner") {
            throw new HttpError(403, "Only the owner can decide ledger proposals.");
        }
    }

    /** Deterministic review always runs; the optional model pass runs only when asked and gated. */
    async runReview(
        options: ReviewOptions & {
            model?: boolean;
            modelSpec?: string;
            generate?: (prompt: string) => Promise<string>;
            checkIdle?: () => Promise<{ idle: boolean; reason?: string }>;
        },
    ): Promise<{ deterministic: ReviewResult; model?: ModelReviewResult }> {
        const store = this.#requireStore();
        const deterministic = runDeterministicReview(store, {
            now: options.now,
            ...(options.minCount === undefined ? {} : { minCount: options.minCount }),
            ...(options.windowDays === undefined ? {} : { windowDays: options.windowDays }),
        });

        if (options.model !== true) {
            return { deterministic };
        }

        const model = await this.runModelReview({
            now: options.now,
            ...(options.modelSpec === undefined ? {} : { modelSpec: options.modelSpec }),
            ...(options.minCount === undefined ? {} : { minCount: options.minCount }),
            ...(options.windowDays === undefined ? {} : { windowDays: options.windowDays }),
            ...(options.generate === undefined ? {} : { generate: options.generate }),
            ...(options.checkIdle === undefined ? {} : { checkIdle: options.checkIdle }),
        });

        return { deterministic, model };
    }

    /** Optional local model review: only a local model, only while the local engine is idle, never cloud. */
    async runModelReview(
        options: {
            now?: number;
            modelSpec?: string;
            minCount?: number;
            windowDays?: number;
            generate?: (prompt: string) => Promise<string>;
            checkIdle?: () => Promise<{ idle: boolean; reason?: string }>;
        } = {},
    ): Promise<ModelReviewResult> {
        const store = this.#requireStore();
        const now = options.now ?? this.#now();
        const modelSpec = options.modelSpec ?? "llama-swap/fast";
        const app = this.#app;

        if (options.generate !== undefined && options.checkIdle !== undefined) {
            return runModelReview(store, {
                now,
                model: modelSpec,
                ...(options.minCount === undefined ? {} : { minCount: options.minCount }),
                ...(options.windowDays === undefined ? {} : { windowDays: options.windowDays }),
                checkIdle: options.checkIdle,
                generate: options.generate,
            });
        }

        if (app === undefined) {
            return {
                skipped: "no app runtime for local model review",
                proposals: [],
                created: 0,
                updated: 0,
            };
        }

        const slash = modelSpec.indexOf("/");

        if (slash <= 0 || slash === modelSpec.length - 1) {
            return {
                skipped: `local model spec must be provider/modelId (got ${modelSpec})`,
                proposals: [],
                created: 0,
                updated: 0,
            };
        }

        const provider = modelSpec.slice(0, slash);
        const modelId = modelSpec.slice(slash + 1);
        const model = app.models.getModel(provider, modelId);

        if (model === undefined) {
            return {
                skipped: `local model ${modelSpec} is not configured`,
                proposals: [],
                created: 0,
                updated: 0,
            };
        }

        const local = app.locality.known(model) === true;

        if (!local) {
            return {
                skipped: `model ${modelSpec} is not known to be local`,
                proposals: [],
                created: 0,
                updated: 0,
            };
        }

        const checkIdle =
            options.checkIdle ??
            (async () => {
                const status = app.gpu.status();

                if (
                    status.serving !== undefined ||
                    status.waiting.length > 0 ||
                    status.loading.length > 0
                ) {
                    return { idle: false, reason: "local engine is busy with a request" };
                }

                if (app.busyConversations().length > 0) {
                    return { idle: false, reason: "sessions are working" };
                }

                const probe = await probeEngineIdle(model.baseUrl ?? "");

                if (!probe.available) {
                    return {
                        idle: false,
                        reason: probe.reason ?? "local engine idle status unavailable",
                    };
                }

                return {
                    idle: probe.idle,
                    ...(probe.reason === undefined ? {} : { reason: probe.reason }),
                };
            });
        const generate =
            options.generate ??
            (async (prompt: string) => {
                const message = await app.models.completeSimple(
                    model,
                    {
                        messages: [
                            {
                                role: "user",
                                content: [{ type: "text", text: prompt }],
                                timestamp: Date.now(),
                            },
                        ],
                    },
                    {
                        maxTokens: 800,
                        temperature: 0,
                        signal: AbortSignal.timeout(60_000),
                    },
                );

                return message.content
                    .map((block) => (block.type === "text" ? block.text : ""))
                    .join("");
            });
        const modelOptions: ModelReviewOptions = {
            now,
            model: modelSpec,
            ...(options.minCount === undefined ? {} : { minCount: options.minCount }),
            ...(options.windowDays === undefined ? {} : { windowDays: options.windowDays }),
            checkIdle,
            generate,
        };

        return runModelReview(store, modelOptions);
    }

    /** Brief ledger health: size, rows, pending proposals, failed writes, and queue state. */
    health(): LedgerHealth {
        const store = this.#store ?? this.#ensureStore();
        const rows = store?.counts() ?? {
            runs: 0,
            toolEvents: 0,
            recalls: 0,
            proposals: 0,
            changes: 0,
        };
        const bytes = store?.bytes() ?? 0;
        const pending = store?.proposals("proposed").length ?? 0;
        const notes: string[] = [];
        const maxBytes = this.#bounds.maxBytes;

        if (store === undefined) {
            notes.push(`Ledger is not open: ${this.#lastError ?? "unknown error"}.`);
        } else {
            notes.push(
                `Retention keeps ${String(this.#bounds.retentionDays)} days, at most ${String(this.#bounds.maxRuns)} runs and ${String(this.#bounds.maxToolEvents)} tool events.`,
            );

            if (bytes > maxBytes * 0.8) {
                notes.push(`Ledger file is near its ${String(maxBytes)} byte bound.`);
            }
        }

        if (pending > 0) {
            notes.push(
                `${String(pending)} proposal${pending === 1 ? "" : "s"} wait${pending === 1 ? "s" : ""} for the owner.`,
            );
        }

        if (this.#failedWrites > 0) {
            notes.push(`${String(this.#failedWrites)} ledger write attempt(s) failed.`);
        }

        if (this.#droppedWrites > 0) {
            notes.push(`${String(this.#droppedWrites)} queued ledger row(s) were dropped.`);
        }

        const resources = process.getActiveResourcesInfo?.().length ?? 0;

        if (resources > 128) {
            notes.push(`Process has ${String(resources)} active resources.`);
        }

        return {
            ok: store !== undefined && this.#failedWrites === 0 && this.#droppedWrites === 0,
            open: store !== undefined,
            schemaVersion: store?.schemaVersion() ?? 0,
            file: basename(this.file),
            bytes,
            bounds: { ...this.#bounds },
            rows,
            pendingProposals: pending,
            failedWrites: this.#failedWrites,
            droppedWrites: this.#droppedWrites,
            queue: {
                pending: this.#queue.length,
                attempts: this.#attempts,
                lastFlushAt: this.#lastFlushAt,
                lastError: this.#lastError,
            },
            process: {
                pid: process.pid,
                node: process.version,
                uptimeSeconds: Math.round(process.uptime()),
                rssBytes: process.memoryUsage().rss,
                activeResources: resources,
            },
            notes,
        };
    }
}

export { DAY_MS };
