/**
 * Deterministic and optional model-assisted metabolism reviews. Deterministic proposals come from repeated ledger
 * errors and repairs; model-assisted proposals use the same redacted evidence and never apply themselves. The owner
 * approves or rejects every proposal, and approved changes are recorded in the ledger.
 */
import type { LedgerErrorGroup, LedgerStore } from "./store.ts";
import { redact, shortHash } from "./privacy.ts";
import type { ProposalKind, ProposalView } from "./types.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

export type ReviewCandidate = {
    id: string;
    fingerprint: string;
    kind: ProposalKind;
    target: string | null;
    title: string;
    body: string;
    evidence: Record<string, unknown>;
};

export type ReviewOptions = {
    now: number;
    minCount?: number;
    windowDays?: number;
};

export type ReviewResult = {
    now: number;
    created: number;
    updated: number;
    unchanged: number;
    pending: ProposalView[];
};

function flatText(text: string, max: number): string {
    const cleaned = redact(text).replace(/\s+/g, " ").trim();

    return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}

function bodyFor(text: string, max: number): string {
    return flatText(text, max);
}

function candidate(
    kind: ProposalKind,
    target: string | null,
    fingerprint: string,
    title: string,
    body: string,
    evidence: Record<string, unknown>,
): ReviewCandidate {
    return {
        id: `p-${shortHash(fingerprint, 12)}`,
        fingerprint,
        kind,
        target,
        title: flatText(title, 120),
        body,
        evidence,
    };
}

function evidenceOf(group: LedgerErrorGroup): Record<string, unknown> {
    return {
        source: group.source,
        ...(group.tool === null ? {} : { tool: group.tool }),
        ...(group.model === null ? {} : { model: group.model }),
        ...(group.profile === null ? {} : { profile: group.profile }),
        signature: group.signature,
        kind: group.kind,
        count: group.count,
        sessions: group.sessions,
        firstAt: group.firstAt,
        lastAt: group.lastAt,
        retries: group.retries,
        fixes: group.fixes,
    };
}

/** Deterministic candidates derived from repeated ledger evidence. No model or network is used. */
export function deterministicCandidates(
    store: LedgerStore,
    options: ReviewOptions,
): ReviewCandidate[] {
    const now = options.now;
    const minCount = Math.max(2, options.minCount ?? 2);
    const since = now - (options.windowDays ?? 14) * DAY_MS;
    const groups = store.errorGroups({ since, limit: 100 });
    const out: ReviewCandidate[] = [];

    for (const group of groups) {
        if (group.count < minCount) {
            continue;
        }

        const evidence = evidenceOf(group);

        if (group.source === "tool" && group.tool !== null) {
            const recovery =
                group.fixes > 0
                    ? "A corrected retry succeeded before; check the arguments and retry."
                    : "Check arguments and preconditions before retrying.";
            const signature = flatText(group.signature, 120);

            out.push(
                candidate(
                    "memory_lesson",
                    null,
                    `lesson:tool:${group.tool}:${group.signature}`,
                    `Repeated ${group.tool} failure`,
                    bodyFor(
                        `Tool ${group.tool} failed ${String(group.count)} times with "${signature}". ${recovery}`,
                        300,
                    ),
                    evidence,
                ),
            );

            const profile =
                group.profile ?? store.profileForToolError(group.tool, group.signature) ?? null;

            if (profile !== null) {
                out.push(
                    candidate(
                        "profile_note",
                        profile,
                        `profile:${profile}:tool:${group.tool}:${group.signature}`,
                        `Profile note for ${profile}`,
                        bodyFor(
                            `On profile ${profile}, ${group.tool} failed ${String(group.count)} times with "${signature}". Review tool repair and loop guard settings.`,
                            400,
                        ),
                        { ...evidence, profile },
                    ),
                );
            }
        } else if (group.source === "run" && group.profile !== null) {
            const signature = flatText(group.signature, 120);

            out.push(
                candidate(
                    "profile_note",
                    group.profile,
                    `profile:${group.profile}:run:${group.model ?? "unknown"}:${group.signature}`,
                    `Run failures on profile ${group.profile}`,
                    bodyFor(
                        `Runs on ${group.model ?? "unknown"} with profile ${group.profile} failed ${String(group.count)} times with "${signature}". Review context budget, timeout, and model settings.`,
                        400,
                    ),
                    evidence,
                ),
            );
        }
    }

    for (const repair of store.repairGroups(since)) {
        if (repair.count < minCount) {
            continue;
        }

        out.push(
            candidate(
                "skill_note",
                repair.tool,
                `skill:tool-repair:${repair.tool}`,
                `Tool repair pattern for ${repair.tool}`,
                bodyFor(
                    `Calls to ${repair.tool} needed argument repair ${String(repair.count)} times. Keep its argument shape explicit and valid JSON.`,
                    400,
                ),
                {
                    source: "repair",
                    tool: repair.tool,
                    count: repair.count,
                    lastAt: repair.lastAt,
                },
            ),
        );
    }

    for (const failed of store.failedRunGroupsByTask(since)) {
        if (failed.count < minCount) {
            continue;
        }

        out.push(
            candidate(
                "skill_note",
                failed.taskKind,
                `skill:${failed.taskKind}:${failed.signature}`,
                `Task note for ${failed.taskKind}`,
                bodyFor(
                    `${failed.taskKind} tasks failed ${String(failed.count)} times with "${flatText(failed.signature, 120)}". Check the task steps and preconditions.`,
                    400,
                ),
                {
                    source: "run",
                    taskKind: failed.taskKind,
                    signature: failed.signature,
                    kind: failed.kind,
                    count: failed.count,
                    lastAt: failed.lastAt,
                },
            ),
        );
    }

    return out;
}

/** Run the deterministic review and store pending proposals idempotently. */
export function runDeterministicReview(store: LedgerStore, options: ReviewOptions): ReviewResult {
    const candidates = deterministicCandidates(store, options);
    let created = 0;
    let updated = 0;
    let unchanged = 0;

    for (const item of candidates) {
        const result = store.upsertProposal({
            id: item.id,
            fingerprint: item.fingerprint,
            kind: item.kind,
            target: item.target,
            title: item.title,
            body: item.body,
            evidence: item.evidence,
            now: options.now,
        });

        if (result.created) {
            created++;
        } else if (result.updated) {
            updated++;
        } else {
            unchanged++;
        }
    }

    return {
        now: options.now,
        created,
        updated,
        unchanged,
        pending: store.proposals("proposed"),
    };
}

/** Evidence digest for the model prompt: counts and redacted signatures only. */
export function reviewEvidenceDigest(
    store: LedgerStore,
    options: ReviewOptions,
): Record<string, unknown> {
    const since = options.now - (options.windowDays ?? 14) * DAY_MS;
    const groups = store.errorGroups({ since, limit: 30 }).map((group) => ({
        source: group.source,
        tool: group.tool,
        model: group.model,
        profile: group.profile,
        signature: group.signature,
        kind: group.kind,
        count: group.count,
        retries: group.retries,
        fixes: group.fixes,
    }));

    return {
        windowDays: options.windowDays ?? 14,
        errors: groups,
        repairs: store.repairGroups(since).slice(0, 20),
        failedTasks: store.failedRunGroupsByTask(since).slice(0, 20),
    };
}

export const MODEL_REVIEW_INSTRUCTION = `You review a redacted error ledger for a coding agent harness. Propose at most 4 small, specific improvements as JSON only: an array of objects with kind ("memory_lesson", "profile_note", or "skill_note"), target (a profile or skill name, or null), title (short), and body (concise, under 280 characters for memory_lesson, 400 otherwise). Base each proposal only on repeated evidence. Never suggest secrets, commands that change permissions, or automatic behavior. Return [] when there is not enough evidence.`;

export type ModelReviewOptions = {
    now: number;
    model: string;
    minCount?: number;
    windowDays?: number;
    checkIdle: () => Promise<{ idle: boolean; reason?: string }>;
    generate: (prompt: string) => Promise<string>;
    maxProposals?: number;
};

export type ModelReviewResult =
    | {
          skipped: string;
          proposals: ProposalView[];
          created: number;
          updated: number;
      }
    | {
          skipped?: undefined;
          model: string;
          proposals: ProposalView[];
          created: number;
          updated: number;
          rejected: number;
      };

/** Parse and validate a model's JSON proposals; nothing is applied, and every proposal stays pending. */
export function parseModelProposals(
    raw: string,
    store: LedgerStore,
    options: { now: number; model: string; maxProposals?: number },
): { proposals: ProposalView[]; created: number; updated: number; rejected: number } {
    const start = raw.indexOf("[");
    const end = raw.lastIndexOf("]");
    let parsed: unknown[] = [];

    if (start >= 0 && end > start) {
        try {
            const value: unknown = JSON.parse(raw.slice(start, end + 1));

            if (Array.isArray(value)) {
                parsed = value;
            }
        } catch {
            parsed = [];
        }
    }

    const allowed = new Set<ProposalKind>(["memory_lesson", "profile_note", "skill_note"]);
    const max = Math.max(1, Math.min(4, options.maxProposals ?? 4));
    const proposals: ProposalView[] = [];
    let created = 0;
    let updated = 0;
    let rejected = 0;

    for (const item of parsed.slice(0, max * 2)) {
        if (proposals.length >= max) {
            break;
        }

        if (item === null || typeof item !== "object" || Array.isArray(item)) {
            rejected++;
            continue;
        }

        const record = item as Record<string, unknown>;
        const kind = typeof record.kind === "string" ? (record.kind as ProposalKind) : null;
        const title = typeof record.title === "string" ? flatText(record.title, 120) : "";
        const rawBody = typeof record.body === "string" ? flatText(record.body, 600) : "";
        const target =
            typeof record.target === "string" && flatText(record.target, 80) !== ""
                ? flatText(record.target, 80)
                : null;

        if (kind === null || !allowed.has(kind) || title === "" || rawBody === "") {
            rejected++;
            continue;
        }

        const body = bodyFor(rawBody, kind === "memory_lesson" ? 300 : 400);
        const fingerprint = `model:${kind}:${target ?? "-"}:${shortHash(body, 16)}`;
        const result = store.upsertProposal({
            id: `p-${shortHash(fingerprint, 12)}`,
            fingerprint,
            kind,
            target,
            title,
            body,
            evidence: { source: "model", model: options.model, review: true },
            now: options.now,
        });

        if (result.created) {
            created++;
        } else if (result.updated) {
            updated++;
        }

        proposals.push(result.proposal);
    }

    return { proposals, created, updated, rejected };
}

/** Optional model-assisted review: skips unless the local engine is idle and a local model can answer. */
export async function runModelReview(
    store: LedgerStore,
    options: ModelReviewOptions,
): Promise<ModelReviewResult> {
    const idle = await options
        .checkIdle()
        .catch(() => ({ idle: false, reason: "idle check failed" }));

    if (!idle.idle) {
        return {
            skipped: idle.reason ?? "local engine is not idle",
            proposals: [],
            created: 0,
            updated: 0,
        };
    }

    const digest = reviewEvidenceDigest(store, options);
    const errorCount = Array.isArray(digest.errors) ? digest.errors.length : 0;
    const repairCount = Array.isArray(digest.repairs) ? digest.repairs.length : 0;
    const taskCount = Array.isArray(digest.failedTasks) ? digest.failedTasks.length : 0;

    if (errorCount === 0 && repairCount === 0 && taskCount === 0) {
        return {
            skipped: "no repeated evidence",
            proposals: [],
            created: 0,
            updated: 0,
        };
    }

    const prompt = `${MODEL_REVIEW_INSTRUCTION}\n\nLedger evidence (redacted):\n${JSON.stringify(digest).slice(0, 6000)}`;
    let raw: string;

    try {
        raw = await options.generate(prompt);
    } catch (error) {
        return {
            skipped: `model review failed: ${flatText(error instanceof Error ? error.message : String(error), 160)}`,
            proposals: [],
            created: 0,
            updated: 0,
        };
    }

    const parsed = parseModelProposals(raw, store, {
        now: options.now,
        model: options.model,
        maxProposals: options.maxProposals,
    });

    return {
        model: options.model,
        ...parsed,
    };
}

/**
 * Ask a local llama-swap or Berth endpoint whether its engine is idle: `/running` must answer 200 with an empty list.
 * An endpoint that does not offer that view returns `available: false`; the caller skips model review without loading
 * anything.
 */
export async function probeEngineIdle(
    baseUrl: string,
    fetchImpl: typeof fetch = fetch,
): Promise<{ available: boolean; idle: boolean; reason?: string }> {
    const root = baseUrl.replace(/\/v1\/?$/, "").replace(/\/+$/, "");

    if (!/^https?:\/\//i.test(root)) {
        return { available: false, idle: false, reason: "local engine endpoint is not http(s)" };
    }

    try {
        const response = await fetchImpl(`${root}/running`, {
            signal: AbortSignal.timeout(2000),
        });

        if (!response.ok) {
            return {
                available: false,
                idle: false,
                reason: `local engine status unavailable (${String(response.status)})`,
            };
        }

        const body: unknown = await response.json();
        const list = Array.isArray(body)
            ? body
            : body !== null && typeof body === "object"
              ? ((body as Record<string, unknown>).running ??
                (body as Record<string, unknown>).models ??
                (body as Record<string, unknown>).data)
              : undefined;

        if (!Array.isArray(list)) {
            return {
                available: false,
                idle: false,
                reason: "local engine status has no model list",
            };
        }

        return list.length === 0
            ? { available: true, idle: true }
            : { available: true, idle: false, reason: "local engine is busy" };
    } catch {
        return { available: false, idle: false, reason: "local engine status unavailable" };
    }
}
