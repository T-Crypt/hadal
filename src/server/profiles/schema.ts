/**
 * The profile schema: one record of the behaviour HADAL applies to a served model, keyed by architecture and
 * context. Every field is plain data; the built-in table (`table.json`) sets the defaults that `default` keeps.
 */
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { THINKING_LEVELS } from "../models.ts";

export type ProfileThinking = {
    /** Level for a role that names none; null keeps the caller's model level. */
    default: ModelThinkingLevel | null;
    /** Default level per role name (plan, review, implement, ...), used only where the role names none. */
    roles: Record<string, ModelThinkingLevel>;
};

export type ProfileToolRepair = "lenient" | "strict";
export type ProfileForkPolicy = "allowed" | "denied" | "preferred";
export type ProfileEditStyle = "exact" | "anchored";

export type Profile = {
    thinking: ProfileThinking;
    /** lenient repairs slightly wrong tool-call JSON before validation (the existing behaviour); strict refuses it. */
    toolRepair: ProfileToolRepair;
    /** Identical calls allowed in one turn before the next is blocked (3: the third is blocked). */
    loopGuard: { repeats: number };
    read: {
        /** Lines a read without an explicit limit returns. */
        limit: number;
        /** Lines of an unread tail the structural map scans. */
        outlineLineBudget: number;
        /** Bytes of an unread tail the structural map reads and decodes. */
        outlineByteBudget: number;
    };
    compaction: {
        /** Free context kept as a fraction of the served window; null keeps `summaryReserve(model)`. */
        reserveFraction: number | null;
        /** Tokens kept verbatim by compaction; null leaves Pi Durable's setting. */
        keepRecentTokens: number | null;
    };
    promptTail: {
        /** append-only adds the optional note only as the final prompt section; off omits it. */
        mode: "append-only" | "off";
        note: string | null;
    };
    /** allowed: fork true works as before; denied: fork true is refused; preferred: a plain spawn forks. */
    fork: ProfileForkPolicy;
    /**
     * Effective anchored-edit style when the anchored-edit module's own `style` setting is not explicitly set; null
     * leaves the module setting (whose default is exact). An explicit module setting always wins.
     */
    editStyle: ProfileEditStyle | null;
};

export type ProfileInput = {
    thinking?: {
        default?: ModelThinkingLevel | null;
        roles?: Record<string, ModelThinkingLevel>;
    };
    toolRepair?: ProfileToolRepair;
    loopGuard?: { repeats?: number };
    read?: Partial<Profile["read"]>;
    compaction?: Partial<Profile["compaction"]>;
    promptTail?: Partial<Profile["promptTail"]>;
    fork?: ProfileForkPolicy;
    editStyle?: ProfileEditStyle | null;
};

export type ProfileRule = {
    architecture: string;
    experts?: number;
    minExperts?: number;
    maxExperts?: number;
    minContextWindow?: number;
    maxContextWindow?: number;
    profile: string;
};

export type ProfileModelEntry = {
    profile?: string;
    architecture?: string;
    experts?: number;
    contextWindow?: number;
};

export const PROFILE_KEYS = [
    "thinking",
    "toolRepair",
    "loopGuard",
    "read",
    "compaction",
    "promptTail",
    "fork",
    "editStyle",
] as const;

export const DEFAULT_PROFILE: Profile = Object.freeze({
    thinking: Object.freeze({ default: null, roles: Object.freeze({}) }),
    toolRepair: "lenient",
    loopGuard: Object.freeze({ repeats: 3 }),
    read: Object.freeze({ limit: 500, outlineLineBudget: 2000, outlineByteBudget: 1_000_000 }),
    compaction: Object.freeze({ reserveFraction: null, keepRecentTokens: null }),
    promptTail: Object.freeze({ mode: "append-only" as const, note: null }),
    fork: "allowed",
    editStyle: null,
}) as Profile;

export const LIMITS = {
    loopGuardRepeats: { min: 1, max: 20 },
    readLimit: { min: 1, max: 100_000 },
    outlineLineBudget: { min: 0, max: 1_000_000 },
    outlineByteBudget: { min: 0, max: 100_000_000 },
    reserveFraction: { min: 0.01, max: 0.9 },
    keepRecentTokens: { max: 100_000_000 },
    noteChars: 2000,
} as const;

/** A fresh copy, so callers cannot change a table's stored profile. */
export function cloneProfile(profile: Profile): Profile {
    return {
        thinking: { default: profile.thinking.default, roles: { ...profile.thinking.roles } },
        toolRepair: profile.toolRepair,
        loopGuard: { ...profile.loopGuard },
        read: { ...profile.read },
        compaction: { ...profile.compaction },
        promptTail: { ...profile.promptTail },
        fork: profile.fork,
        editStyle: profile.editStyle,
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(
    value: Record<string, unknown>,
    allowed: readonly string[],
    where: string,
    errors: string[],
): boolean {
    let ok = true;

    for (const key of Object.keys(value)) {
        if (!allowed.includes(key)) {
            errors.push(`${where}.${key} is not a known field`);
            ok = false;
        }
    }

    return ok;
}

function wholeIn(
    value: unknown,
    range: { min?: number; max?: number },
    where: string,
    errors: string[],
): number | undefined {
    if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        (range.min !== undefined && value < range.min) ||
        (range.max !== undefined && value > range.max)
    ) {
        const bounds =
            range.min !== undefined && range.max !== undefined
                ? ` from ${range.min} to ${range.max}`
                : range.min !== undefined
                  ? ` of at least ${range.min}`
                  : ` of at most ${range.max}`;

        errors.push(`${where} must be a whole number${bounds}`);

        return undefined;
    }

    return value;
}

function level(value: unknown, where: string, errors: string[]): ModelThinkingLevel | undefined {
    if (typeof value === "string" && (THINKING_LEVELS as readonly string[]).includes(value)) {
        return value as ModelThinkingLevel;
    }

    errors.push(`${where} must be one of ${THINKING_LEVELS.join(", ")}`);

    return undefined;
}

/**
 * Check one partial profile and return only the fields it set, or every error that refuses it. Unknown fields,
 * wrong types and out-of-range values are errors; nothing is repaired silently.
 */
export function parseProfileFields(
    raw: unknown,
    where: string,
): { value?: ProfileInput; errors: string[] } {
    const errors: string[] = [];

    if (!isRecord(raw)) {
        return { errors: [`${where} must be an object`] };
    }

    onlyKeys(raw, PROFILE_KEYS, where, errors);
    const out: ProfileInput = {};

    if (raw.thinking !== undefined) {
        if (!isRecord(raw.thinking)) {
            errors.push(`${where}.thinking must be an object`);
        } else {
            onlyKeys(raw.thinking, ["default", "roles"], `${where}.thinking`, errors);
            const thinking: NonNullable<ProfileInput["thinking"]> = {};

            if (raw.thinking.default !== undefined) {
                if (raw.thinking.default === null) {
                    thinking.default = null;
                } else {
                    const parsed = level(raw.thinking.default, `${where}.thinking.default`, errors);

                    if (parsed !== undefined) {
                        thinking.default = parsed;
                    }
                }
            }

            if (raw.thinking.roles !== undefined) {
                if (!isRecord(raw.thinking.roles)) {
                    errors.push(`${where}.thinking.roles must be an object`);
                } else {
                    const roles: Record<string, ModelThinkingLevel> = {};

                    for (const [role, asked] of Object.entries(raw.thinking.roles)) {
                        if (role.length === 0 || role.length > 64) {
                            errors.push(
                                `${where}.thinking.roles key ${JSON.stringify(role)} must be 1 to 64 characters`,
                            );
                            continue;
                        }

                        const parsed = level(asked, `${where}.thinking.roles.${role}`, errors);

                        if (parsed !== undefined) {
                            roles[role] = parsed;
                        }
                    }

                    thinking.roles = roles;
                }
            }

            out.thinking = thinking;
        }
    }

    if (raw.toolRepair !== undefined) {
        if (raw.toolRepair === "lenient" || raw.toolRepair === "strict") {
            out.toolRepair = raw.toolRepair;
        } else {
            errors.push(`${where}.toolRepair must be "lenient" or "strict"`);
        }
    }

    if (raw.loopGuard !== undefined) {
        if (!isRecord(raw.loopGuard)) {
            errors.push(`${where}.loopGuard must be an object`);
        } else {
            onlyKeys(raw.loopGuard, ["repeats"], `${where}.loopGuard`, errors);
            const loopGuard: { repeats?: number } = {};

            if (raw.loopGuard.repeats !== undefined) {
                const parsed = wholeIn(
                    raw.loopGuard.repeats,
                    LIMITS.loopGuardRepeats,
                    `${where}.loopGuard.repeats`,
                    errors,
                );

                if (parsed !== undefined) {
                    loopGuard.repeats = parsed;
                }
            }

            out.loopGuard = loopGuard;
        }
    }

    if (raw.read !== undefined) {
        if (!isRecord(raw.read)) {
            errors.push(`${where}.read must be an object`);
        } else {
            onlyKeys(
                raw.read,
                ["limit", "outlineLineBudget", "outlineByteBudget"],
                `${where}.read`,
                errors,
            );
            const read: NonNullable<ProfileInput["read"]> = {};

            for (const [key, range] of [
                ["limit", LIMITS.readLimit],
                ["outlineLineBudget", LIMITS.outlineLineBudget],
                ["outlineByteBudget", LIMITS.outlineByteBudget],
            ] as const) {
                if (raw.read[key] !== undefined) {
                    const parsed = wholeIn(raw.read[key], range, `${where}.read.${key}`, errors);

                    if (parsed !== undefined) {
                        read[key] = parsed;
                    }
                }
            }

            out.read = read;
        }
    }

    if (raw.compaction !== undefined) {
        if (!isRecord(raw.compaction)) {
            errors.push(`${where}.compaction must be an object`);
        } else {
            onlyKeys(
                raw.compaction,
                ["reserveFraction", "keepRecentTokens"],
                `${where}.compaction`,
                errors,
            );
            const compaction: NonNullable<ProfileInput["compaction"]> = {};

            if (raw.compaction.reserveFraction !== undefined) {
                const value = raw.compaction.reserveFraction;

                if (value === null) {
                    compaction.reserveFraction = null;
                } else if (
                    typeof value !== "number" ||
                    !Number.isFinite(value) ||
                    value < LIMITS.reserveFraction.min ||
                    value > LIMITS.reserveFraction.max
                ) {
                    errors.push(
                        `${where}.compaction.reserveFraction must be null or a number from ${LIMITS.reserveFraction.min} to ${LIMITS.reserveFraction.max}`,
                    );
                } else {
                    compaction.reserveFraction = value;
                }
            }

            if (raw.compaction.keepRecentTokens !== undefined) {
                const value = raw.compaction.keepRecentTokens;

                if (value === null) {
                    compaction.keepRecentTokens = null;
                } else {
                    const parsed = wholeIn(
                        value,
                        { min: 0, max: LIMITS.keepRecentTokens.max },
                        `${where}.compaction.keepRecentTokens`,
                        errors,
                    );

                    if (parsed !== undefined) {
                        compaction.keepRecentTokens = parsed;
                    }
                }
            }

            out.compaction = compaction;
        }
    }

    if (raw.promptTail !== undefined) {
        if (!isRecord(raw.promptTail)) {
            errors.push(`${where}.promptTail must be an object`);
        } else {
            onlyKeys(raw.promptTail, ["mode", "note"], `${where}.promptTail`, errors);
            const promptTail: NonNullable<ProfileInput["promptTail"]> = {};

            if (raw.promptTail.mode !== undefined) {
                if (raw.promptTail.mode === "append-only" || raw.promptTail.mode === "off") {
                    promptTail.mode = raw.promptTail.mode;
                } else {
                    errors.push(`${where}.promptTail.mode must be "append-only" or "off"`);
                }
            }

            if (raw.promptTail.note !== undefined) {
                const note = raw.promptTail.note;

                if (note === null) {
                    promptTail.note = null;
                } else if (
                    typeof note !== "string" ||
                    note.length > LIMITS.noteChars ||
                    note.includes("\0")
                ) {
                    errors.push(
                        `${where}.promptTail.note must be null or text of at most ${LIMITS.noteChars} characters`,
                    );
                } else {
                    promptTail.note = note;
                }
            }

            out.promptTail = promptTail;
        }
    }

    if (raw.fork !== undefined) {
        if (raw.fork === "allowed" || raw.fork === "denied" || raw.fork === "preferred") {
            out.fork = raw.fork;
        } else {
            errors.push(`${where}.fork must be "allowed", "denied", or "preferred"`);
        }
    }

    if (raw.editStyle !== undefined) {
        if (raw.editStyle === null || raw.editStyle === "exact" || raw.editStyle === "anchored") {
            out.editStyle = raw.editStyle;
        } else {
            errors.push(`${where}.editStyle must be null, "exact", or "anchored"`);
        }
    }

    return errors.length === 0 ? { value: out, errors } : { errors };
}

/** A profile with `input` merged over `base`, field by field, as a fresh copy. */
export function mergeProfile(base: Profile, input: ProfileInput): Profile {
    const next = cloneProfile(base);

    if (input.thinking !== undefined) {
        if (input.thinking.default !== undefined) {
            next.thinking.default = input.thinking.default;
        }

        if (input.thinking.roles !== undefined) {
            Object.assign(next.thinking.roles, input.thinking.roles);
        }
    }

    if (input.toolRepair !== undefined) {
        next.toolRepair = input.toolRepair;
    }

    if (input.loopGuard?.repeats !== undefined) {
        next.loopGuard.repeats = input.loopGuard.repeats;
    }

    if (input.read !== undefined) {
        Object.assign(next.read, input.read);
    }

    if (input.compaction !== undefined) {
        if (input.compaction.reserveFraction !== undefined) {
            next.compaction.reserveFraction = input.compaction.reserveFraction;
        }

        if (input.compaction.keepRecentTokens !== undefined) {
            next.compaction.keepRecentTokens = input.compaction.keepRecentTokens;
        }
    }

    if (input.promptTail !== undefined) {
        if (input.promptTail.mode !== undefined) {
            next.promptTail.mode = input.promptTail.mode;
        }

        if (input.promptTail.note !== undefined) {
            next.promptTail.note = input.promptTail.note;
        }
    }

    if (input.fork !== undefined) {
        next.fork = input.fork;
    }

    if (input.editStyle !== undefined) {
        next.editStyle = input.editStyle;
    }

    return next;
}
