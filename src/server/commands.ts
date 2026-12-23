/**
 * What people ask of HADAL: start and rename sessions, send messages (steer or queue), stop, withdraw, and change the
 * model, thinking level, or folder of a conversation; compact or reset its context and set its instructions; fork it,
 * or send a message again; set plan mode, a goal, or scheduled messages; and remove a session's worktree. Every
 * command checks who may do it, and changes others should know about become activity lines in the session's chat.
 * The command groups live in `commands/`; this class keeps the surface `PocketApp` and extensions call.
 */
import type { Context } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef, SubmissionId, Task, Tx } from "@earendil-works/pi-durable";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import type { Schedule } from "./docs.ts";
import type { Interrupt } from "./resend.ts";
import type { Attachment, CommandsContext, Followed, SubmitRequest } from "./commands/shared.ts";
import type { BulkArchiveRequest, BulkArchiveResult } from "./commands/sessions.ts";
import type { Dismissal } from "./commands/subagents.ts";
import {
    archiveSessions,
    continuePiSession,
    createSession,
    defaultModel,
    updateSession,
} from "./commands/sessions.ts";
import { removeSessionWorktree } from "./commands/worktrees.ts";
import { messageText, note, submit } from "./commands/messages.ts";
import { abort, dropHeld, editHeld, retryLimit, sendHeld } from "./commands/held.ts";
import { editQueued, moveQueued, withdraw } from "./commands/queue.ts";
import { configure, reset, setInstructions, compact } from "./commands/conversation.ts";
import {
    approvePlan,
    followRouter,
    setBrowserUse,
    setPlan,
    setRouter,
    setSubagents,
} from "./commands/policies.ts";
import { cancelSchedule, schedule } from "./commands/schedules.ts";
import { unwatchPr, watchPr } from "./commands/watches.ts";
import { addHook, hooks, removeHook } from "./commands/hooks.ts";
import { clearGoal, setGoal } from "./commands/goals.ts";
import { fork, resend } from "./commands/forks.ts";
import { createFollowTask, dismissSubagent } from "./commands/subagents.ts";
import { createInterruptTask } from "./commands/queue.ts";

export type { Attachment, SubmitRequest };
export type { BulkArchiveRequest, BulkArchiveResult };
export { dealtWith } from "./commands/subagents.ts";

export class Commands {
    readonly #ctx: CommandsContext;
    /**
     * Follows a person's message to a failed subagent to its end and settles the failure by it (`settle`): a task of the
     * parent's, beside its work, so a restart before the run ends still settles it, as the subagent's reports do HADAL's
     * work. It finds the message by its request id, and never sends one (`followed`). Answered, the parent's activity
     * says who dealt with the failure. A message left in the queue by a run that failed ends it, settling nothing.
     */
    readonly followTask: Task<Followed, { phase: "wait" }, null, object>;
    /** An Interrupt (`submit`, `moveQueued`): it stops the run it was made for, by that run's id. */
    readonly interruptTask: Task<Interrupt, { phase: "send" }, null, object>;

    constructor(app: PocketApp) {
        this.interruptTask = createInterruptTask(app);
        this.followTask = createFollowTask(app);
        this.#ctx = {
            app,
            followTask: this.followTask,
            interruptTask: this.interruptTask,
            announced: new Set<string>(),
            api: this,
        };
    }

    /** Start a session in a folder; with `worktree`, in a git worktree of its own made from that folder. */
    async createSession(
        user: User,
        request: { cwd?: string; title?: string; worktree?: unknown; client?: string },
        {
            projectDefaults = true,
            model,
            thinkingLevel,
            init,
        }: {
            projectDefaults?: boolean;
            /** A model the caller already checked: it replaces the default, in the commit that makes the session. */
            model?: ModelRef;
            thinkingLevel?: ModelThinkingLevel;
            /** Runs in the commit that makes the session, after its entry is written. */
            init?: (tx: Tx, id: ConversationId) => Promise<void>;
        } = {},
    ): Promise<{ id: ConversationId }> {
        return createSession(this.#ctx, user, request, {
            projectDefaults,
            model,
            thinkingLevel,
            init,
        });
    }

    async continuePiSession(user: User, path: string): Promise<{ id: ConversationId }> {
        return continuePiSession(this.#ctx, user, path);
    }

    async removeWorktree(id: ConversationId, user: User, force: unknown): Promise<void> {
        return removeSessionWorktree(this.#ctx, id, user, force);
    }

    defaultModel(): { model?: ModelRef; thinkingLevel?: ModelThinkingLevel } {
        return defaultModel(this.#ctx);
    }

    async updateSession(
        id: ConversationId,
        user: User,
        patch: { title?: string; archived?: boolean },
    ): Promise<{ repeating: number }> {
        return updateSession(this.#ctx, id, user, patch);
    }

    async archiveSessions(user: User, request: BulkArchiveRequest): Promise<BulkArchiveResult> {
        return archiveSessions(this.#ctx, user, request);
    }

    async submit(
        id: ConversationId,
        user: User,
        request: SubmitRequest,
        via?: string,
        admission?: {
            beforeSubmit(): Promise<{ user: User; context: Context }>;
            afterSubmit(): void;
        },
    ): Promise<{ submissionId: SubmissionId; requestId: string }> {
        return submit(this.#ctx, id, user, request, via, admission);
    }

    async dismissSubagent(id: ConversationId, user: User, at: unknown): Promise<Dismissal> {
        return dismissSubagent(this.#ctx, id, user, at);
    }

    messageText(user: Pick<User, "name">, text: string): string {
        return messageText(this.#ctx, user, text);
    }

    async note(id: ConversationId, user: User, text: string): Promise<void> {
        return note(this.#ctx, id, user, text);
    }

    async retryLimit(id: ConversationId, user: User): Promise<boolean> {
        return retryLimit(this.#ctx, id, user);
    }

    async abort(id: ConversationId, user: User): Promise<void> {
        return abort(this.#ctx, id, user);
    }

    async sendHeld(id: ConversationId, user: User): Promise<number> {
        return sendHeld(this.#ctx, id, user);
    }

    async dropHeld(id: ConversationId, user: User, key: string): Promise<void> {
        return dropHeld(this.#ctx, id, user, key);
    }

    async editHeld(
        id: ConversationId,
        user: User,
        key: string,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        return editHeld(this.#ctx, id, user, key);
    }

    async withdraw(id: ConversationId, user: User, submissionId: number): Promise<string> {
        return withdraw(this.#ctx, id, user, submissionId);
    }

    async editQueued(
        id: ConversationId,
        user: User,
        submissionId: number,
    ): Promise<{ text: string; attachments: Attachment[] }> {
        return editQueued(this.#ctx, id, user, submissionId);
    }

    async moveQueued(
        id: ConversationId,
        user: User,
        submissionId: number,
        mode: string,
    ): Promise<void> {
        return moveQueued(this.#ctx, id, user, submissionId, mode);
    }

    async configure(
        id: ConversationId,
        user: User,
        request: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
            pipPanel?: boolean;
        },
    ): Promise<void> {
        return configure(this.#ctx, id, user, request);
    }

    async reset(id: ConversationId, user: User, note: unknown): Promise<void> {
        return reset(this.#ctx, id, user, note);
    }

    async setInstructions(id: ConversationId, user: User, text: unknown): Promise<void> {
        return setInstructions(this.#ctx, id, user, text);
    }

    async setSubagents(
        id: ConversationId,
        user: User,
        request: { mode?: unknown; models?: unknown },
    ): Promise<void> {
        return setSubagents(this.#ctx, id, user, request);
    }

    async followRouter(user: User, routerId: string): Promise<void> {
        return followRouter(this.#ctx, user, routerId);
    }

    async setRouter(id: ConversationId, user: User, router: unknown): Promise<void> {
        return setRouter(this.#ctx, id, user, router);
    }

    async setPlan(id: ConversationId, user: User, on: unknown): Promise<void> {
        return setPlan(this.#ctx, id, user, on);
    }

    async setBrowserUse(id: ConversationId, user: User, on: unknown): Promise<void> {
        return setBrowserUse(this.#ctx, id, user, on);
    }

    async approvePlan(id: ConversationId, user: User): Promise<{ submissionId: SubmissionId }> {
        return approvePlan(this.#ctx, id, user);
    }

    async schedule(
        id: ConversationId,
        user: User,
        request: { when?: unknown; zone?: unknown },
    ): Promise<Schedule> {
        return schedule(this.#ctx, id, user, request);
    }

    async cancelSchedule(id: ConversationId, user: User, scheduleId: string): Promise<void> {
        return cancelSchedule(this.#ctx, id, user, scheduleId);
    }

    async watchPr(id: ConversationId, user: User, pr: unknown): Promise<{ number: number }> {
        return watchPr(this.#ctx, id, user, pr);
    }

    async unwatchPr(id: ConversationId, user: User): Promise<void> {
        return unwatchPr(this.#ctx, id, user);
    }

    async hooks(user: User) {
        return hooks(this.#ctx, user);
    }

    async addHook(
        user: User,
        body: {
            target?: unknown;
            name?: unknown;
            instructions?: unknown;
            signed?: unknown;
            anyone?: unknown;
        },
    ) {
        return addHook(this.#ctx, user, body);
    }

    async removeHook(user: User, hookId: string): Promise<void> {
        return removeHook(this.#ctx, user, hookId);
    }

    async setGoal(id: ConversationId, user: User, command: unknown): Promise<void> {
        return setGoal(this.#ctx, id, user, command);
    }

    async clearGoal(id: ConversationId, user: User): Promise<void> {
        return clearGoal(this.#ctx, id, user);
    }

    async fork(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        return fork(this.#ctx, id, user, request);
    }

    async resend(
        id: ConversationId,
        user: User,
        request: { entryId?: unknown; text?: unknown; model?: unknown; worktree?: unknown },
    ): Promise<{ id: ConversationId }> {
        return resend(this.#ctx, id, user, request);
    }

    async compact(id: ConversationId, user: User, instructions: string | undefined): Promise<void> {
        return compact(this.#ctx, id, user, instructions);
    }
}
