/**
 * Skills, prompt templates, and project trust: where HADAL looks for skills for a session's folder, the owner's trust
 * answer for a project, and the prompt templates a conversation offers. HADAL's settings are reread in the background
 * when stale, as Pi's CLI or a person can change them while HADAL runs.
 */
import { getAgentDir, type SettingsManager, type Skill } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import { isAbsolute } from "node:path";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { expandHome } from "../paths.ts";
import { loadPromptTemplates, type PromptTemplate, type SkillCommand } from "../prompts.ts";
import {
    loadSessionSkills,
    projectDistrusted,
    type ProjectTrust,
    readProjectTrust,
    saveProjectTrust,
    type SkillSources,
    type TrustChoice,
} from "../skills.ts";

/** How long a read of HADAL's settings serves skills and trust before it is read again. */
const SETTINGS_STALE_MS = 30_000;

export interface SkillsContext {
    settings(): SettingsManager;
    home: string;
    workspaceScheme(cwd: string): string | undefined;
    cwdOf(id: ConversationId): string;
}

export class Skills {
    readonly #ctx: SkillsContext;
    /** When Pi's settings were last read: Pi's CLI, or a person, can change them while HADAL runs. */
    #settingsReadAt = Date.now();

    constructor(ctx: SkillsContext) {
        this.#ctx = ctx;
    }

    /**
     * What says where HADAL's skills are, besides a session's folder: HADAL's folder and settings, and the home folder. HADAL's
     * settings are read again when the copy is older than `SETTINGS_STALE_MS`, in the background: a change (such as
     * `defaultProjectTrust`) counts from the request after.
     */
    #skillSources(): SkillSources {
        const settings = this.#ctx.settings();

        if (Date.now() - this.#settingsReadAt >= SETTINGS_STALE_MS) {
            this.#settingsReadAt = Date.now();
            settings.reload().catch(() => {
                // Unreadable now: the last good settings stay.
            });
        }

        let settingsPaths: string[] = [];
        let defaultProjectTrust: SkillSources["defaultProjectTrust"] = "ask";

        try {
            settingsPaths = settings.getSkillPaths();
            defaultProjectTrust = settings.getDefaultProjectTrust();
        } catch {
            // Unreadable settings: the default folders still count, and no project is trusted unasked.
        }

        return {
            agentDir: getAgentDir(),
            home: this.#ctx.home,
            settingsPaths,
            defaultProjectTrust,
        };
    }

    /** HADAL's skills for a session working in `cwd`, from the places HADAL looks (`skills.ts`). */
    skills(cwd: string): Skill[] {
        if (this.#ctx.workspaceScheme(cwd) !== undefined) {
            return [];
        }

        return loadSessionSkills(cwd, this.#skillSources());
    }

    /**
     * Whether HADAL trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner decides which projects HADAL trusts.");
        }

        const cwd = this.#ctx.cwdOf(id);

        if (this.#ctx.workspaceScheme(cwd) !== undefined) {
            throw new HttpError(400, "Project trust is not available for remote workspaces.");
        }

        return readProjectTrust(cwd, this.#skillSources());
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        // Before anything is saved: only the owner may read it, or answer.
        const now = this.projectTrust(id, user);

        if (now.unreadable) {
            throw new HttpError(
                409,
                "Pi's trust store (~/.pi/agent/trust.json) cannot be read, so no answer can be saved. Mend or delete it first.",
            );
        }

        if (choice === "trust-parent" && now.parent === undefined) {
            throw new HttpError(400, "This folder has no folder above it.");
        }

        saveProjectTrust(this.#ctx.cwdOf(id), getAgentDir(), choice);

        return this.projectTrust(id, user);
    }

    /** HADAL's skills in a conversation's folder, to run as `/skill:name`. */
    skillCommands(id: ConversationId): SkillCommand[] {
        try {
            return this.skills(this.#ctx.cwdOf(id)).map((skill) => ({
                name: skill.name,
                description: skill.description,
                path: skill.filePath,
                baseDir: skill.baseDir,
            }));
        } catch {
            return [];
        }
    }

    /** HADAL's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        let paths: string[] = [];

        try {
            paths = this.#ctx.settings().getPromptTemplatePaths();
        } catch {
            // Unreadable settings: the default folders still count.
        }

        const cwd = this.#ctx.cwdOf(id);

        // A remote workspace has no project folder here: only HADAL's own templates and whole paths.
        if (this.#ctx.workspaceScheme(cwd) !== undefined) {
            return loadPromptTemplates(
                this.#ctx.home,
                getAgentDir(),
                paths.filter((path) => isAbsolute(expandHome(path.trim()))),
                { project: false },
            );
        }

        // A project told "Don't trust" offers none of its own, as its .pi/skills.
        return loadPromptTemplates(cwd, getAgentDir(), paths, {
            project: !projectDistrusted(cwd, this.#skillSources()),
        });
    }
}
