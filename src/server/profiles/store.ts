/**
 * The profile table and its owner overrides. The built-in table is `table.json` beside this file; the owner adds or
 * overrides profiles, rules, and model facts in `profiles/*.json` of the data folder. Files are checked for changes
 * on next use, so an edit applies without a restart. A file or entry that fails validation is left out with a
 * warning and the previous value (or `default`) stays.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
    cloneProfile,
    DEFAULT_PROFILE,
    mergeProfile,
    parseProfileFields,
    type Profile,
    type ProfileInput,
    type ProfileModelEntry,
    type ProfileRule,
} from "./schema.ts";

const TABLE_FILE = fileURLToPath(new URL("./table.json", import.meta.url));

export type ModelFactsSource = "model" | "engine" | "models.json" | "profiles" | "option";

export type ModelFacts = {
    spec: string;
    provider?: string;
    modelId?: string;
    architecture?: string;
    experts?: number;
    contextWindow?: number;
    sources: {
        architecture?: ModelFactsSource;
        experts?: ModelFactsSource;
        contextWindow?: ModelFactsSource;
    };
};

export type ProfileSelection = {
    name: string;
    profile: Profile;
    source: "override" | "architecture" | "default";
    reason: string;
    facts: ModelFacts;
};

export type ModelLike = {
    provider: string;
    id: string;
    contextWindow?: number;
    maxTokens?: number;
    baseUrl?: string;
    api?: string;
};

export type Metadata = {
    architecture?: string;
    experts?: number;
    contextWindow?: number;
};

export type ProfilesOptions = {
    dataDir?: string;
    agentDir?: string;
    warn?: (line: string) => void;
    /** Local engine metadata (such as llama-swap's /v1/models meta); must not load a model or reach a provider. */
    engineFacts?: (model: ModelLike) => Metadata | undefined;
};

type LoadedRule = ProfileRule & { where: string };
type LoadedModel = ProfileModelEntry & { where: string };

type LoadedTable = {
    profiles: Map<string, Profile>;
    rules: LoadedRule[];
    models: Map<string, LoadedModel>;
    warnings: string[];
};

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, max: number): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }

    const trimmed = value.trim();

    return trimmed.length > 0 && trimmed.length <= max && !/[\r\n\0]/.test(trimmed)
        ? trimmed
        : undefined;
}

function cleanExperts(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1024
        ? value
        : undefined;
}

function cleanContext(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0
        ? value
        : undefined;
}

function parseRule(raw: unknown, where: string): { rule?: ProfileRule; error?: string } {
    if (!isRecord(raw)) {
        return { error: `${where}: rule must be an object` };
    }

    const keys = [
        "architecture",
        "experts",
        "minExperts",
        "maxExperts",
        "minContextWindow",
        "maxContextWindow",
        "profile",
    ];
    const unknown = Object.keys(raw).find((key) => !keys.includes(key));

    if (unknown !== undefined) {
        return { error: `${where}: rule field ${unknown} is not known` };
    }

    const architecture = cleanText(raw.architecture, 120);
    const profile = cleanText(raw.profile, 64);

    if (architecture === undefined || profile === undefined) {
        return { error: `${where}: rule needs architecture and profile text` };
    }

    if (!PROFILE_NAME.test(profile)) {
        return { error: `${where}: profile ${JSON.stringify(profile)} is not a profile name` };
    }

    const rule: ProfileRule = { architecture, profile };
    const checks = [
        ["experts", cleanExperts, { min: 0, max: 1024 }],
        ["minExperts", cleanExperts, { min: 0, max: 1024 }],
        ["maxExperts", cleanExperts, { min: 0, max: 1024 }],
        ["minContextWindow", cleanContext, { min: 1 }],
        ["maxContextWindow", cleanContext, { min: 1 }],
    ] as const;

    for (const [key, clean, range] of checks) {
        if (raw[key] === undefined) {
            continue;
        }

        const value = clean(raw[key]);

        if (value === undefined || ("max" in range && value > range.max)) {
            return { error: `${where}: rule ${key} is not a valid whole number` };
        }

        (rule as Record<string, unknown>)[key] = value;
    }

    if (
        rule.minExperts !== undefined &&
        rule.maxExperts !== undefined &&
        rule.minExperts > rule.maxExperts
    ) {
        return { error: `${where}: minExperts is more than maxExperts` };
    }

    if (
        rule.minContextWindow !== undefined &&
        rule.maxContextWindow !== undefined &&
        rule.minContextWindow > rule.maxContextWindow
    ) {
        return { error: `${where}: minContextWindow is more than maxContextWindow` };
    }

    return { rule };
}

function parseModelEntry(
    raw: unknown,
    where: string,
): { entry?: ProfileModelEntry; error?: string } {
    if (!isRecord(raw)) {
        return { error: `${where}: model entry must be an object` };
    }

    const keys = ["profile", "architecture", "experts", "contextWindow"];
    const unknown = Object.keys(raw).find((key) => !keys.includes(key));

    if (unknown !== undefined) {
        return { error: `${where}: model field ${unknown} is not known` };
    }

    const entry: ProfileModelEntry = {};

    if (raw.profile !== undefined) {
        const profile = cleanText(raw.profile, 64);

        if (profile === undefined || !PROFILE_NAME.test(profile)) {
            return { error: `${where}: profile must be a profile name` };
        }

        entry.profile = profile;
    }

    if (raw.architecture !== undefined) {
        const architecture = cleanText(raw.architecture, 120);

        if (architecture === undefined) {
            return { error: `${where}: architecture must be text of 1 to 120 characters` };
        }

        entry.architecture = architecture;
    }

    if (raw.experts !== undefined) {
        const experts = cleanExperts(raw.experts);

        if (experts === undefined) {
            return { error: `${where}: experts must be a whole number from 0 to 1024` };
        }

        entry.experts = experts;
    }

    if (raw.contextWindow !== undefined) {
        const contextWindow = cleanContext(raw.contextWindow);

        if (contextWindow === undefined) {
            return { error: `${where}: contextWindow must be a positive whole number` };
        }

        entry.contextWindow = contextWindow;
    }

    return { entry };
}

function parseProfileDefinition(
    name: string,
    raw: unknown,
    where: string,
): { input?: ProfileInput; extends?: string; error?: string } {
    if (!isRecord(raw)) {
        return { error: `${where}: profile ${name} must be an object` };
    }

    const withoutExtends: Record<string, unknown> = {};
    let extendsName: string | undefined;

    for (const [key, value] of Object.entries(raw)) {
        if (key === "extends") {
            const parsed = cleanText(value, 64);

            if (parsed === undefined || !PROFILE_NAME.test(parsed)) {
                return { error: `${where}: profile ${name} has an invalid extends` };
            }

            extendsName = parsed;
        } else if (key === "name") {
            // A name inside a profile document is checked by the caller.
        } else {
            withoutExtends[key] = value;
        }
    }

    const fields = parseProfileFields(withoutExtends, `${where}: profile ${name}`);

    if (fields.errors.length > 0) {
        return { error: fields.errors.join("; ") };
    }

    return {
        input: fields.value ?? {},
        ...(extendsName === undefined ? {} : { extends: extendsName }),
    };
}

function readBuiltIn(): unknown {
    return JSON.parse(readFileSync(TABLE_FILE, "utf8")) as unknown;
}

function metadataFromModelEntry(raw: unknown): { metadata: Metadata; problems: string[] } {
    if (!isRecord(raw)) {
        return { metadata: {}, problems: [] };
    }

    const metadata: Metadata = {};
    const problems: string[] = [];

    if (raw.architecture !== undefined) {
        const value = cleanText(raw.architecture, 120);

        if (value === undefined) {
            problems.push("architecture must be text of 1 to 120 characters");
        } else {
            metadata.architecture = value;
        }
    }

    if (raw.experts !== undefined) {
        const value = cleanExperts(raw.experts);

        if (value === undefined) {
            problems.push("experts must be a whole number from 0 to 1024");
        } else {
            metadata.experts = value;
        }
    }

    if (raw.contextWindow !== undefined) {
        const value = cleanContext(raw.contextWindow);

        if (value === undefined) {
            problems.push("contextWindow must be a positive whole number");
        } else {
            metadata.contextWindow = value;
        }
    }

    return { metadata, problems };
}

function modelsJsonMetadata(path: string, warn: (line: string) => void): Map<string, Metadata> {
    const out = new Map<string, Metadata>();

    if (!existsSync(path)) {
        return out;
    }

    let parsed: unknown;

    try {
        parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    } catch {
        warn(`${path}: cannot read model metadata (not plain JSON); ignored`);

        return out;
    }

    const providers = isRecord(parsed) ? parsed.providers : undefined;

    if (!isRecord(providers)) {
        return out;
    }

    for (const [provider, providerRaw] of Object.entries(providers)) {
        if (!isRecord(providerRaw) || !Array.isArray(providerRaw.models)) {
            continue;
        }

        for (const modelRaw of providerRaw.models as unknown[]) {
            if (!isRecord(modelRaw) || typeof modelRaw.id !== "string" || modelRaw.id === "") {
                continue;
            }

            const { metadata, problems } = metadataFromModelEntry(modelRaw);

            for (const problem of problems) {
                warn(`${path}: ${provider}/${modelRaw.id}: ${problem}; ignored`);
            }

            if (Object.keys(metadata).length > 0) {
                out.set(`${provider}/${modelRaw.id}`, metadata);
            }
        }
    }

    return out;
}

function cleanMetadata(raw: Metadata | undefined): Metadata {
    if (raw === undefined) {
        return {};
    }

    const out: Metadata = {};
    const architecture = cleanText(raw.architecture, 120);

    if (architecture !== undefined) {
        out.architecture = architecture;
    }

    if (raw.experts !== undefined) {
        const experts = cleanExperts(raw.experts);

        if (experts !== undefined) {
            out.experts = experts;
        }
    }

    if (raw.contextWindow !== undefined) {
        const contextWindow = cleanContext(raw.contextWindow);

        if (contextWindow !== undefined) {
            out.contextWindow = contextWindow;
        }
    }

    return out;
}

export class Profiles {
    readonly #dataDir: string | undefined;
    readonly #agentDir: string | undefined;
    readonly #warn: (line: string) => void;
    readonly #engineFacts: ((model: ModelLike) => Metadata | undefined) | undefined;
    #key: string | undefined;
    #loaded: LoadedTable = {
        profiles: new Map([["default", cloneProfile(DEFAULT_PROFILE)]]),
        rules: [],
        models: new Map(),
        warnings: [],
    };
    #modelsJson = new Map<string, Metadata>();

    constructor(options: ProfilesOptions = {}) {
        this.#dataDir = options.dataDir;
        this.#agentDir = options.agentDir;
        this.#warn = options.warn ?? (() => {});
        this.#engineFacts = options.engineFacts;
    }

    #files(): { name: string; path: string; key: string }[] {
        if (this.#dataDir === undefined) {
            return [];
        }

        const dir = join(this.#dataDir, "profiles");
        let names: string[];

        try {
            names = readdirSync(dir)
                .filter((name) => name.endsWith(".json"))
                .sort();
        } catch {
            return [];
        }

        const files: { name: string; path: string; key: string }[] = [];

        for (const name of names) {
            const path = join(dir, name);

            try {
                const stat = statSync(path);

                if (!stat.isFile()) {
                    continue;
                }

                files.push({
                    name,
                    path,
                    key: `${name}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`,
                });
            } catch {
                // A file removed between listing and stat: next use sees the new listing.
            }
        }

        return files;
    }

    #modelsPath(): string | undefined {
        return this.#agentDir === undefined ? undefined : join(this.#agentDir, "models.json");
    }

    #modelsKey(): string {
        const path = this.#modelsPath();

        if (path === undefined) {
            return "";
        }

        try {
            const stat = statSync(path);

            return `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
        } catch {
            return "missing";
        }
    }

    #ensure(): LoadedTable {
        const files = this.#files();
        const modelsPath = this.#modelsPath();
        const key = `${files.map((file) => file.key).join("|")}#${this.#modelsKey()}`;

        if (this.#key === key) {
            return this.#loaded;
        }

        this.#key = key;
        const loaded = this.#load(files, modelsPath);

        this.#loaded = loaded;

        for (const warning of loaded.warnings) {
            this.#warn(warning);
        }

        return loaded;
    }

    /** Load tables afresh on the next use, even if no file changed (for an explicit refresh). */
    reload(): void {
        this.#key = undefined;
    }

    #load(files: { name: string; path: string }[], modelsPath: string | undefined): LoadedTable {
        const profiles = new Map<string, Profile>();
        const warnings: string[] = [];
        let rules: LoadedRule[] = [];
        let builtInRules: LoadedRule[] = [];
        const modelRaw: { spec: string; raw: unknown; where: string }[] = [];
        const builtInModelRaw: { spec: string; raw: unknown; where: string }[] = [];

        const problem = (line: string, fatal: boolean) => {
            if (fatal) {
                throw new Error(`Invalid built-in profiles table: ${line}`);
            }

            warnings.push(line);
        };

        const applyOverlay = (doc: unknown, where: string, builtIn: boolean): void => {
            if (!isRecord(doc)) {
                problem(`${where}: table overlay must be an object`, builtIn);

                return;
            }

            const allowed = ["profiles", "rules", "models", ...(builtIn ? ["version"] : [])];
            const unknown = Object.keys(doc).find((key) => !allowed.includes(key));

            if (unknown !== undefined) {
                problem(`${where}: unknown field ${unknown}`, builtIn);

                return;
            }

            if (doc.profiles !== undefined) {
                if (!isRecord(doc.profiles)) {
                    problem(`${where}: profiles must be an object`, builtIn);
                } else {
                    for (const [name, raw] of Object.entries(doc.profiles)) {
                        if (!PROFILE_NAME.test(name)) {
                            problem(
                                `${where}: profile name ${JSON.stringify(name)} is invalid`,
                                builtIn,
                            );
                            continue;
                        }

                        const parsed = parseProfileDefinition(name, raw, where);

                        if (parsed.error !== undefined) {
                            problem(parsed.error, builtIn);
                            continue;
                        }

                        let base: Profile;

                        if (parsed.extends !== undefined) {
                            const found = profiles.get(parsed.extends);

                            if (found === undefined || parsed.extends === name) {
                                problem(
                                    `${where}: profile ${name} extends unknown profile ${parsed.extends}`,
                                    builtIn,
                                );
                                continue;
                            }

                            base = found;
                        } else {
                            base = profiles.get(name) ?? profiles.get("default") ?? DEFAULT_PROFILE;
                        }

                        profiles.set(name, mergeProfile(base, parsed.input ?? {}));
                    }
                }
            }

            const targetRules = builtIn ? builtInRules : rules;

            if (doc.rules !== undefined) {
                if (!Array.isArray(doc.rules)) {
                    problem(`${where}: rules must be a list`, builtIn);
                } else {
                    for (const raw of doc.rules as unknown[]) {
                        const parsed = parseRule(raw, where);

                        if (parsed.error !== undefined || parsed.rule === undefined) {
                            problem(parsed.error ?? `${where}: invalid rule`, builtIn);
                        } else {
                            targetRules.push({ ...parsed.rule, where });
                        }
                    }
                }
            }

            if (doc.models !== undefined) {
                if (!isRecord(doc.models)) {
                    problem(`${where}: models must be an object`, builtIn);
                } else {
                    const targetModels = builtIn ? builtInModelRaw : modelRaw;

                    for (const [spec, raw] of Object.entries(doc.models)) {
                        if (spec.trim() === "" || /[\r\n\0]/.test(spec) || spec.length > 400) {
                            problem(
                                `${where}: model key ${JSON.stringify(spec)} is invalid`,
                                builtIn,
                            );
                            continue;
                        }

                        targetModels.push({ spec, raw, where });
                    }
                }
            }
        };

        // Built-in table first: its own rules are the fallback after owner rules.
        applyOverlay(readBuiltIn(), "built-in table", true);

        if (!profiles.has("default")) {
            profiles.set("default", cloneProfile(DEFAULT_PROFILE));
        }

        // Owner files: `table.json` first, then the rest sorted by name; each is a table overlay
        // ({profiles, rules, models}) or one profile document.
        const ordered = [...files].sort((left, right) => {
            if (left.name === "table.json") {
                return -1;
            }

            if (right.name === "table.json") {
                return 1;
            }

            return left.name.localeCompare(right.name);
        });

        for (const file of ordered) {
            const where = `profiles/${file.name}`;
            let doc: unknown;

            try {
                doc = JSON.parse(readFileSync(file.path, "utf8")) as unknown;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);

                warnings.push(`${where}: invalid JSON (${message}); ignored`);
                continue;
            }

            if (!isRecord(doc)) {
                warnings.push(`${where}: must be a JSON object; ignored`);
                continue;
            }

            const overlay = "profiles" in doc || "rules" in doc || "models" in doc;

            if (overlay) {
                applyOverlay(doc, where, false);
                continue;
            }

            const stem = basename(file.name, ".json");
            const named = doc.name === undefined ? stem : cleanText(doc.name, 64);

            if (named === undefined || !PROFILE_NAME.test(named)) {
                warnings.push(`${where}: profile name is invalid; ignored`);
                continue;
            }

            if (
                doc.name !== undefined &&
                (typeof doc.name !== "string" || doc.name.trim() !== named)
            ) {
                warnings.push(`${where}: name must be a profile name; ignored`);
                continue;
            }

            const parsed = parseProfileDefinition(named, doc, where);

            if (parsed.error !== undefined) {
                warnings.push(parsed.error);
                continue;
            }

            let base: Profile;

            if (parsed.extends !== undefined) {
                const found = profiles.get(parsed.extends);

                if (found === undefined || parsed.extends === named) {
                    warnings.push(
                        `${where}: profile ${named} extends unknown profile ${parsed.extends}; ignored`,
                    );
                    continue;
                }

                base = found;
            } else {
                base = profiles.get(named) ?? profiles.get("default") ?? DEFAULT_PROFILE;
            }

            profiles.set(named, mergeProfile(base, parsed.input ?? {}));
        }

        // Owner rules run first, then the built-in table's rules. Drop one naming no known profile.
        const checkedRules: LoadedRule[] = [];

        for (const rule of [...rules, ...builtInRules]) {
            if (!profiles.has(rule.profile)) {
                problem(
                    `${rule.where}: rule for ${rule.architecture} names unknown profile ${rule.profile}; ignored`,
                    rule.where === "built-in table",
                );
                continue;
            }

            checkedRules.push(rule);
        }

        rules = checkedRules;

        // Model facts and explicit assignments: invalid entries are ignored; a later valid entry wins.
        const models = new Map<string, LoadedModel>();
        const entries = [...builtInModelRaw, ...modelRaw];

        for (const entry of entries) {
            const parsed = parseModelEntry(entry.raw, `${entry.where} models[${entry.spec}]`);

            if (parsed.error !== undefined || parsed.entry === undefined) {
                problem(
                    `${parsed.error ?? `${entry.where}: invalid model entry`}; ignored`,
                    entry.where === "built-in table",
                );
                continue;
            }

            if (parsed.entry.profile !== undefined && !profiles.has(parsed.entry.profile)) {
                problem(
                    `${entry.where} models[${entry.spec}]: names unknown profile ${parsed.entry.profile}; ignored`,
                    entry.where === "built-in table",
                );
                continue;
            }

            models.set(entry.spec, { ...parsed.entry, where: entry.where });
        }

        this.#modelsJson =
            modelsPath === undefined
                ? new Map()
                : modelsJsonMetadata(modelsPath, (line) => {
                      this.#warn(line);
                  });

        return { profiles, rules, models, warnings };
    }

    /** Warnings from the current table load (invalid files, profiles, rules, model metadata). */
    warnings(): readonly string[] {
        return this.#ensure().warnings;
    }

    /** Profile names in the current table, in load order. */
    names(): string[] {
        return [...this.#ensure().profiles.keys()];
    }

    #facts(
        loaded: LoadedTable,
        model: {
            provider?: string;
            id?: string;
            contextWindow?: number;
            baseUrl?: string;
            api?: string;
        },
        spec: string,
        extra?: Metadata,
    ): { facts: ModelFacts; override: LoadedModel | undefined; loaded: LoadedTable } {
        const facts: ModelFacts = { spec, sources: {} };

        if (model.provider !== undefined) {
            facts.provider = model.provider;
        }

        if (model.id !== undefined) {
            facts.modelId = model.id;
        }

        const apply = (metadata: Metadata, source: ModelFactsSource) => {
            if (metadata.architecture !== undefined) {
                facts.architecture = metadata.architecture;
                facts.sources.architecture = source;
            }

            if (metadata.experts !== undefined) {
                facts.experts = metadata.experts;
                facts.sources.experts = source;
            }

            if (metadata.contextWindow !== undefined) {
                facts.contextWindow = metadata.contextWindow;
                facts.sources.contextWindow = source;
            }
        };

        if (
            model.contextWindow !== undefined &&
            Number.isSafeInteger(model.contextWindow) &&
            model.contextWindow > 0
        ) {
            facts.contextWindow = model.contextWindow;
            facts.sources.contextWindow = "model";
        }

        if (
            model.provider !== undefined &&
            model.id !== undefined &&
            this.#engineFacts !== undefined
        ) {
            try {
                const engine = cleanMetadata(
                    this.#engineFacts({
                        provider: model.provider,
                        id: model.id,
                        ...(model.contextWindow === undefined
                            ? {}
                            : { contextWindow: model.contextWindow }),
                        ...(model.baseUrl === undefined ? {} : { baseUrl: model.baseUrl }),
                        ...(model.api === undefined ? {} : { api: model.api }),
                    }),
                );

                apply(engine, "engine");
            } catch {
                // A broken metadata source must never break detection: the other sources and default stand.
            }
        }

        const fromJson = this.#modelsJson.get(spec);

        if (fromJson !== undefined) {
            apply(cleanMetadata(fromJson), "models.json");
        }

        if (extra !== undefined) {
            apply(cleanMetadata(extra), "option");
        }

        const override = loaded.models.get(spec);

        if (override !== undefined) {
            apply(
                {
                    ...(override.architecture === undefined
                        ? {}
                        : { architecture: override.architecture }),
                    ...(override.experts === undefined ? {} : { experts: override.experts }),
                    ...(override.contextWindow === undefined
                        ? {}
                        : { contextWindow: override.contextWindow }),
                },
                "profiles",
            );
        }

        return { facts, override, loaded };
    }

    #ruleMatches(rule: LoadedRule, facts: ModelFacts): boolean {
        if (facts.architecture === undefined) {
            return false;
        }

        if (rule.architecture.trim().toLowerCase() !== facts.architecture.trim().toLowerCase()) {
            return false;
        }

        const expertRule =
            rule.experts !== undefined ||
            rule.minExperts !== undefined ||
            rule.maxExperts !== undefined;

        if (expertRule) {
            if (facts.experts === undefined) {
                return false;
            }

            if (rule.experts !== undefined && facts.experts !== rule.experts) {
                return false;
            }

            if (rule.minExperts !== undefined && facts.experts < rule.minExperts) {
                return false;
            }

            if (rule.maxExperts !== undefined && facts.experts > rule.maxExperts) {
                return false;
            }
        }

        const contextRule =
            rule.minContextWindow !== undefined || rule.maxContextWindow !== undefined;

        if (contextRule) {
            if (facts.contextWindow === undefined) {
                return false;
            }

            if (
                rule.minContextWindow !== undefined &&
                facts.contextWindow < rule.minContextWindow
            ) {
                return false;
            }

            if (
                rule.maxContextWindow !== undefined &&
                facts.contextWindow > rule.maxContextWindow
            ) {
                return false;
            }
        }

        return true;
    }

    #select(
        model: {
            provider?: string;
            id?: string;
            contextWindow?: number;
            baseUrl?: string;
            api?: string;
        },
        spec: string,
        extra?: Metadata,
    ): ProfileSelection {
        return this.#selectWith(this.#ensure(), model, spec, extra);
    }

    #selectWith(
        loaded: LoadedTable,
        model: {
            provider?: string;
            id?: string;
            contextWindow?: number;
            baseUrl?: string;
            api?: string;
        },
        spec: string,
        extra?: Metadata,
    ): ProfileSelection {
        const { facts, override } = this.#facts(loaded, model, spec, extra);
        const fallback = (): ProfileSelection => ({
            name: "default",
            profile: cloneProfile(loaded.profiles.get("default") ?? DEFAULT_PROFILE),
            source: "default",
            reason:
                facts.architecture === undefined
                    ? "no architecture metadata for this model"
                    : `unknown architecture ${JSON.stringify(facts.architecture)}` +
                      (facts.experts === undefined ? "" : `, experts ${String(facts.experts)}`) +
                      (facts.contextWindow === undefined
                          ? ""
                          : `, context ${String(facts.contextWindow)}`),
            facts,
        });

        if (override?.profile !== undefined) {
            const chosen = loaded.profiles.get(override.profile);

            if (chosen === undefined) {
                return {
                    ...fallback(),
                    reason: `override names unknown profile ${override.profile}; using default`,
                };
            }

            return {
                name: override.profile,
                profile: cloneProfile(chosen),
                source: "override",
                reason: `model override for ${spec} (${override.where})`,
                facts,
            };
        }

        for (const rule of loaded.rules) {
            if (!this.#ruleMatches(rule, facts)) {
                continue;
            }

            const chosen = loaded.profiles.get(rule.profile);

            if (chosen === undefined) {
                continue;
            }

            return {
                name: rule.profile,
                profile: cloneProfile(chosen),
                source: "architecture",
                reason:
                    `architecture ${String(facts.architecture)}` +
                    (facts.experts === undefined ? "" : `, experts ${String(facts.experts)}`) +
                    (facts.contextWindow === undefined
                        ? ""
                        : `, context ${String(facts.contextWindow)}`) +
                    ` matched rule for ${rule.profile} (${rule.where})`,
                facts,
            };
        }

        return fallback();
    }

    /** Select the profile for a known model object; reads local metadata only and never loads or calls a model. */
    selectForModel(model: ModelLike): ProfileSelection {
        return this.#select(model, `${model.provider}/${model.id}`);
    }

    /**
     * Select for a `provider/modelId` (or bare id) from the local metadata files; optional `extra` facts come from
     * an inspector's flags, not from a model request.
     */
    selectForSpec(spec: string, extra?: Metadata): ProfileSelection {
        const slash = spec.indexOf("/");
        const provider = slash > 0 ? spec.slice(0, slash) : undefined;
        const id = slash > 0 ? spec.slice(slash + 1) : spec;

        return this.#select(
            {
                ...(provider === undefined ? {} : { provider }),
                id,
            },
            spec,
            extra,
        );
    }

    /**
     * One load of the table for a batch of lookups (such as the compaction reader's pass over every model), so
     * the owner files are checked once and each model reads the shared profile without copying it.
     */
    snapshot(): {
        profileForModel(model: ModelLike): Profile;
        defaultProfile(): Profile;
        warnings: readonly string[];
    } {
        const loaded = this.#ensure();

        return {
            profileForModel: (model) =>
                this.#selectWith(loaded, model, `${model.provider}/${model.id}`).profile,
            defaultProfile: () => loaded.profiles.get("default") ?? DEFAULT_PROFILE,
            warnings: loaded.warnings,
        };
    }

    /** The `default` profile, for a conversation with no model or an unknown one. */
    defaultSelection(): ProfileSelection {
        const loaded = this.#ensure();

        return {
            name: "default",
            profile: cloneProfile(loaded.profiles.get("default") ?? DEFAULT_PROFILE),
            source: "default",
            reason: "no model",
            facts: { spec: "", sources: {} },
        };
    }

    /** Whether any loaded profile asks for anchored edits (a tool wrapper chooses its schema on this). */
    hasAnchoredEditStyle(): boolean {
        for (const profile of this.#ensure().profiles.values()) {
            if (profile.editStyle === "anchored") {
                return true;
            }
        }

        return false;
    }

    /** Whether a profile name is in the current table. */
    has(name: string): boolean {
        return this.#ensure().profiles.has(name);
    }

    /** One named profile, or undefined. */
    profile(name: string): Profile | undefined {
        const found = this.#ensure().profiles.get(name);

        return found === undefined ? undefined : cloneProfile(found);
    }
}
