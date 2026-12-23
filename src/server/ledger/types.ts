/** Shared row and result shapes for the run ledger (`docs/ledger.md`). */

export type LedgerAudience = "session" | "private";
export type RunOutcome = "done" | "failed" | "aborted";
export type ToolOutcome = "ok" | "error" | "blocked" | "interrupted" | "repaired" | "approval";
export type ProposalKind = "memory_lesson" | "profile_note" | "skill_note";
export type ProposalStatus = "proposed" | "approved" | "rejected";

/** One finished run's durable row. No prompt text, message text, or tool output is stored. */
export type LedgerRunInput = {
    runId: string;
    sessionId: number | null;
    audience: LedgerAudience;
    model: string | null;
    provider: string | null;
    profile: string | null;
    taskKind: string;
    outcome: RunOutcome;
    startedAt: number;
    endedAt: number;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    cost: number;
    errorSignature: string | null;
    errorKind: string | null;
    approvalNeeded: boolean;
    approvalDecision: string | null;
};

/** One tool call, repair, or approval event. */
export type LedgerToolInput = {
    eventKey: string;
    runId: string | null;
    sessionId: number | null;
    audience: LedgerAudience;
    tool: string;
    outcome: ToolOutcome;
    errorSignature: string | null;
    errorKind: string | null;
    repaired: boolean;
    retryOf: string | null;
    fixFor: string | null;
    approvalId: string | null;
    approvalNeeded: boolean;
    approvalDecision: string | null;
    createdAt: number;
};

/** One recall hint offered or query made. */
export type LedgerRecallInput = {
    eventKey: string | null;
    sessionId: number | null;
    audience: LedgerAudience;
    signature: string | null;
    tool: string | null;
    hit: boolean;
    source: "hint" | "query";
    createdAt: number;
};

export type LedgerEvent =
    | { type: "run"; row: LedgerRunInput }
    | { type: "tool"; row: LedgerToolInput }
    | { type: "recall"; row: LedgerRecallInput };

export type ProposalView = {
    id: string;
    fingerprint: string;
    kind: ProposalKind;
    target: string | null;
    title: string;
    body: string;
    evidence: Record<string, unknown>;
    status: ProposalStatus;
    createdAt: number;
    updatedAt: number;
    decidedAt: number | null;
    decidedBy: string | null;
    appliedAt: number | null;
    applyResult: Record<string, unknown> | null;
};

export type LedgerBounds = {
    retentionDays: number;
    maxRuns: number;
    maxToolEvents: number;
    maxRecalls: number;
    maxProposals: number;
    maxBytes: number;
};

export const DEFAULT_BOUNDS: LedgerBounds = {
    retentionDays: 90,
    maxRuns: 5000,
    maxToolEvents: 20000,
    maxRecalls: 5000,
    maxProposals: 2000,
    maxBytes: 8 * 1024 * 1024,
};

export type LedgerMetrics = {
    from: number;
    to: number;
    runs: {
        total: number;
        done: number;
        failed: number;
        aborted: number;
        successRate: number;
        cost: number;
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheWriteTokens: number;
    };
    errors: {
        toolErrors: number;
        repeatedErrors: number;
        repeatErrorRate: number;
        failedRuns: number;
    };
    recalls: { total: number; hits: number };
    approvals: { requested: number; allowed: number; denied: number };
};

export type LedgerChangeView = {
    proposalId: string;
    kind: ProposalKind;
    target: string | null;
    summary: string;
    appliedAt: number;
    before: LedgerMetrics | null;
    after: LedgerMetrics | null;
    delta: {
        successRate: number;
        repeatErrorRate: number;
        recallHits: number;
    } | null;
};
