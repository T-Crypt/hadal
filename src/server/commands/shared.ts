/**
 * Shared pieces of HADAL's commands: the context each command group runs with, the requests people send, and the small
 * helpers more than one group uses.
 */
import { sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, SubmissionId, Task } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { describe, HttpError } from "../errors.ts";
import type { Interrupt } from "../resend.ts";

export const context = BACKGROUND_CONTEXT;

export type Attachment = { path: string; name: string; mime: string; size: number };

export interface SubmitRequest {
    text: string;
    attachments?: Attachment[];
    /**
     * `steer` joins the running work after its current tool round; `interrupt` stops the run at once (as Stop does) and
     * sends the message to the idle conversation; anything else queues a follow-up while busy.
     */
    mode?: "steer" | "followUp" | "interrupt";
    /** Client-generated, so a retried POST does not submit twice. */
    requestId: string;
    /** Send the files the message mentions with `@` along with it, so HADAL need not read them first. */
    inlineFiles?: boolean;
    /**
     * Lantern only: the session a passage quoted in the message came from (Ask Lantern by a selection). Lantern gets which session
     * it is, unseen by people (`CONTEXT_BLOCK`).
     */
    about?: { session: number };
}

export type ConfigureRequest = {
    model?: { provider: string; modelId: string };
    thinkingLevel?: string;
    cwd?: string;
    pipPanel?: boolean;
};

/** A person's message to a failed subagent (`subagent`, its conversation), followed to its end; `failure`, its own then. */
export type Followed = { subagent: number; requestId: string; failure: number; by: string };

/** What a command group shares: the app, the durable tasks made once, the message-sent memory, and the command surface. */
export interface CommandsContext {
    readonly app: PocketApp;
    readonly followTask: Task<Followed, { phase: "wait" }, null, object>;
    readonly interruptTask: Task<Interrupt, { phase: "send" }, null, object>;
    /** Submissions `message.sent` went out for lately: a retry that raced its first try finds its id here. */
    readonly announced: Set<string>;
    /** The public methods, for a group that calls another group's command. */
    readonly api: CommandsApi;
}

/** The public methods command groups call on each other. */
export interface CommandsApi {
    submit(
        id: ConversationId,
        user: User,
        request: SubmitRequest,
        via?: string,
        admission?: {
            beforeSubmit(): Promise<{ user: User; context: Context }>;
            afterSubmit(): void;
        },
    ): Promise<{ submissionId: SubmissionId; requestId: string }>;
    configure(id: ConversationId, user: User, request: ConfigureRequest): Promise<void>;
    setRouter(id: ConversationId, user: User, router: unknown): Promise<void>;
    messageText(user: Pick<User, "name">, text: string): string;
}

// A name can hold " (", so the path is the part that ends with "-name".
export function attachedFile(line: string, uploads: string): Attachment[] {
    const tail = /, ([^,]+), (\d+) bytes\)(?: \[Image: .*)?$/.exec(line);

    if (!line.startsWith("- ") || tail === null) {
        return [];
    }

    const head = line.slice(2, tail.index);

    for (let at = head.indexOf(" ("); at !== -1; at = head.indexOf(" (", at + 1)) {
        const path = head.slice(0, at);
        const name = head.slice(at + 2);

        if (path.startsWith(uploads + sep) && path.endsWith(`-${name}`)) {
            const mime = tail[1] === "unknown type" ? "" : tail[1]!;

            return [{ path, name, mime, size: Number(tail[2]) }];
        }
    }

    return [];
}

export const MAX_TITLE = 120;
/** A title as stored: one line, so it cannot pass for more lines where it is quoted (Lantern's lists, reports). */
export const oneLine = (title: string): string =>
    title.replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);

/** An entry id from a request, or a 400. */
export function entryIdOf(value: unknown): number {
    const id = Number(value);

    if (!Number.isInteger(id) || id < 0) {
        throw new HttpError(400, "entryId must be a message id");
    }

    return id;
}

/** A request's model, when it names one, must name a provider and a model id. */
export function checkModel(asked: { provider?: unknown; modelId?: unknown } | undefined): void {
    if (
        asked !== undefined &&
        (typeof asked !== "object" ||
            asked === null ||
            typeof asked.provider !== "string" ||
            typeof asked.modelId !== "string")
    ) {
        throw new HttpError(400, "model must name a provider and a model id");
    }
}

/** A message HADAL could not answer, other than one someone stopped, shows as an error to the people there. */
export function reportUnanswered(
    app: PocketApp,
    id: ConversationId,
    settled: Promise<{ status: string; reason?: string; detail?: unknown }>,
): void {
    void settled.then(
        (result) => {
            if (result.status === "unanswered" && result.reason !== "aborted") {
                const detail =
                    result.detail === undefined
                        ? ""
                        : `: ${JSON.stringify(result.detail).slice(0, 400)}`;

                app.notice("error", `No answer (${result.reason})${detail}`, id);
            }
        },
        (error: unknown) => app.notice("error", describe(error), id),
    );
}
