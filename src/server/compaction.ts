/**
 * Pi's compaction settings for Pi Durable, with each model's own thresholds: HADAL's `compaction.modelOverrides`, keyed
 * by `provider/modelId`, resolved by HADAL itself (its checks, project over user settings). Where HADAL's settings give no
 * `reserveTokens`, each model gets room for its summary (`summaryReserve`).
 *
 * `compaction.pruneToolOutput` (default on) turns the pruner on and off: when compaction selects the messages to
 * summarise, they are first replaced by a deterministic note in which old tool results are masked, and the LLM
 * summary runs only if that note would still leave the context over its limit (`pruner.ts`).
 * `compaction.pruneKeepLast` (default 2) is how many of the range's tool results the note keeps in full.
 */
import type { SettingsManager } from "@earendil-works/pi-coding-agent";
import {
    type CompactionPolicy,
    type CompactionSettings,
    DEFAULT_COMPACTION_POLICY,
} from "@earendil-works/pi-durable";
import { describe } from "./errors.ts";

/** What `summaryReserve` reads of a model. */
export type ReserveModel = {
    readonly provider: string;
    readonly id: string;
    readonly contextWindow: number;
    readonly maxTokens: number;
    readonly baseUrl?: string;
    readonly api?: string;
};

/**
 * The most free context kept by default. Pi Durable's summary budget is then 26,214 tokens: room for a long session's
 * summary (about 16,000 tokens of output, thinking included, in the session that showed the fault), without compacting
 * much earlier than before.
 */
export const RESERVE_LIMIT = 32_768;

/**
 * The free context kept for a model when Pi's settings give none. Pi Durable writes a summary in at most 80% of it
 * (`maxTokens = 0.8 × reserveTokens`), and that budget holds the model's thinking as well as the summary. Its default,
 * 16,384, gives 13,107 tokens, and a long session's summary grows past that: each one folds in the one before, so a
 * session whose summary hits the limit can no longer compact, and every run after fails. This keeps room for all the
 * output the model can write, up to `RESERVE_LIMIT` and a quarter of its context window, and never less than HADAL
 * Durable's default.
 */
export function summaryReserve(model: ReserveModel): number {
    const fallback = DEFAULT_COMPACTION_POLICY.reserveTokens;
    const output = model.maxTokens > 0 ? Math.ceil(model.maxTokens / 0.8) : RESERVE_LIMIT;
    const quarter = model.contextWindow > 0 ? Math.floor(model.contextWindow / 4) : fallback;

    return Math.max(fallback, Math.min(output, RESERVE_LIMIT, quarter));
}

/** The model names that HADAL's settings (user and project, merged) give compaction values of their own. */
function overridden(settings: SettingsManager): string[] {
    return Object.keys(settings.getSettings().compaction?.modelOverrides ?? {});
}

const FIELDS = ["reserveTokens", "keepRecentTokens"] as const;

const whole = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** HADAL's general values; one that HADAL refuses is left out, not all of them. */
function readGeneral(
    settings: SettingsManager,
    once: (message: string) => void,
): Partial<CompactionPolicy> {
    try {
        return settings.getCompactionSettings();
    } catch {
        const general: Partial<CompactionPolicy> = { enabled: settings.getCompactionEnabled() };

        for (const field of FIELDS) {
            try {
                general[field] =
                    field === "reserveTokens"
                        ? settings.getCompactionReserveTokens()
                        : settings.getCompactionKeepRecentTokens();
            } catch (error) {
                once(`HADAL's compaction.${field} is left out: ${describe(error)}`);
            }
        }

        return general;
    }
}

/**
 * What Pi Durable compacts by, read afresh at each call: HADAL's settings, and for each model with values of its own,
 * those. A value HADAL refuses is left out and reported once through `warn`, so the others still count: a general value
 * falls back to Pi Durable's own, and an override that is refused (not a whole number, or a name with no provider) goes
 * whole.
 */
export function compactionReader(
    settings: SettingsManager,
    warn: (message: string) => void,
    models: () => Iterable<ReserveModel> = () => [],
    profileFor?: () => (model: ReserveModel) =>
        | {
              compaction: { reserveFraction: number | null; keepRecentTokens: number | null };
          }
        | undefined,
): () => CompactionSettings {
    const warned = new Set<string>();

    const once = (message: string) => {
        if (!warned.has(message)) {
            warned.add(message);
            warn(message);
        }
    };

    return () => {
        const general = readGeneral(settings, once);
        const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

        for (const name of overridden(settings)) {
            try {
                const slash = name.indexOf("/");
                const entry = settings.getSettings().compaction?.modelOverrides?.[name];

                if (slash <= 0) {
                    throw new Error("the name must be provider/modelId");
                }

                if (typeof entry !== "object" || entry === null) {
                    throw new Error("expected an object");
                }

                const own: Partial<CompactionPolicy> = {};

                for (const field of FIELDS) {
                    const value = entry[field] ?? general[field];

                    if (value === undefined) {
                        continue;
                    }

                    if (!whole(value)) {
                        throw new Error(
                            `${field} ${JSON.stringify(value)} is not a non-negative integer`,
                        );
                    }

                    own[field] = value;
                }

                modelOverrides[name] = own;
            } catch (error) {
                once(
                    `HADAL's compaction.modelOverrides[${JSON.stringify(name)}] is left out: ${describe(error)}`,
                );
            }
        }

        // No reserve set in HADAL's settings: each model gets room for its summary, or the profile's fraction of its
        // served context. A profile's keepRecentTokens applies too where the owner set no value. Explicit settings
        // (general or that model's override) always win.
        const profileOf = (() => {
            try {
                return profileFor?.();
            } catch {
                return undefined;
            }
        })();
        const rawCompaction = settings.getSettings().compaction as
            | {
                  reserveTokens?: unknown;
                  keepRecentTokens?: unknown;
                  modelOverrides?: Record<string, unknown>;
              }
            | undefined;
        const rawOverrides = rawCompaction?.modelOverrides;
        const noGeneralReserve = rawCompaction?.reserveTokens === undefined;
        const noGeneralKeep = rawCompaction?.keepRecentTokens === undefined;

        for (const model of models()) {
            const name = `${model.provider}/${model.id}`;
            let profile:
                | {
                      compaction: {
                          reserveFraction: number | null;
                          keepRecentTokens: number | null;
                      };
                  }
                | undefined;

            try {
                profile = profileOf?.(model);
            } catch {
                profile = undefined;
            }

            if (noGeneralReserve) {
                const own = modelOverrides[name];
                const rawReserve =
                    rawOverrides !== undefined
                        ? (rawOverrides[name] as { reserveTokens?: unknown } | undefined)
                              ?.reserveTokens
                        : undefined;
                const fraction = profile?.compaction.reserveFraction;
                const reserve =
                    fraction !== null && fraction !== undefined && model.contextWindow > 0
                        ? Math.max(1, Math.floor(model.contextWindow * fraction))
                        : summaryReserve(model);

                if (own === undefined) {
                    modelOverrides[name] = { reserveTokens: reserve };
                } else if (rawReserve === undefined) {
                    own.reserveTokens = reserve;
                }
            }

            if (noGeneralKeep) {
                const keep = profile?.compaction.keepRecentTokens;

                if (keep !== null && keep !== undefined) {
                    const own = modelOverrides[name];
                    const rawKeep =
                        rawOverrides !== undefined
                            ? (rawOverrides[name] as { keepRecentTokens?: unknown } | undefined)
                                  ?.keepRecentTokens
                            : undefined;

                    if (own === undefined) {
                        modelOverrides[name] = { keepRecentTokens: keep };
                    } else if (rawKeep === undefined) {
                        own.keepRecentTokens = keep;
                    }
                }
            }
        }

        return Object.keys(modelOverrides).length === 0 ? general : { ...general, modelOverrides };
    };
}

/**
 * HADAL's settings reader has no key for Pi Durable's background compaction, so it would always start 32768 tokens before
 * the limit. `compaction.backgroundTokens` in HADAL's settings sets it; 0 turns it off, which suits a local model that
 * serves one request at a time (a background summary only waits behind the turn it was meant to overlap).
 */
export function withBackground<T extends object>(
    base: T,
    settings: Pick<SettingsManager, "getSettings">,
): T & { backgroundTokens?: number } {
    let background: unknown;

    try {
        background = (settings.getSettings() as { compaction?: { backgroundTokens?: unknown } })
            .compaction?.backgroundTokens;
    } catch {
        return base;
    }

    return whole(background) ? { ...base, backgroundTokens: background } : base;
}

/** How the pruner behaves when HADAL's settings say nothing, or say something invalid. */
export const PRUNE_DEFAULTS = { pruneToolOutput: true, pruneKeepLast: 2 } as const;

/** The most tool results the note may keep in full: more is a summary, not a prune. */
export const PRUNE_KEEP_LAST_MAX = 10;

export type PruneSettings = { pruneToolOutput: boolean; pruneKeepLast: number };

/** `compaction.pruneToolOutput` and `compaction.pruneKeepLast` from HADAL's settings, with the defaults. */
export function pruneSettings(settings: Pick<SettingsManager, "getSettings">): PruneSettings {
    let compaction: unknown;

    try {
        compaction = (settings.getSettings() as { compaction?: unknown }).compaction;
    } catch {
        return { ...PRUNE_DEFAULTS };
    }

    const block = (compaction ?? {}) as { pruneToolOutput?: unknown; pruneKeepLast?: unknown };
    const enabled =
        typeof block.pruneToolOutput === "boolean"
            ? block.pruneToolOutput
            : PRUNE_DEFAULTS.pruneToolOutput;
    const keepLast =
        typeof block.pruneKeepLast === "number" &&
        Number.isSafeInteger(block.pruneKeepLast) &&
        block.pruneKeepLast >= 0 &&
        block.pruneKeepLast <= PRUNE_KEEP_LAST_MAX
            ? block.pruneKeepLast
            : PRUNE_DEFAULTS.pruneKeepLast;

    return { pruneToolOutput: enabled, pruneKeepLast: keepLast };
}
