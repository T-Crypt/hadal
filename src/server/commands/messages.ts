/**
 * Messages to HADAL: sending them, expanding skills and templates, mentioning files, naming sessions, and notes.
 */
import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { extname } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { SessionActivityDoc, SessionsDoc } from "../docs.ts";
import { ATTACHMENTS_HEADING, CONTEXT_BLOCK, FILE_BLOCK, NOTE_ENTRY } from "../entry-format.ts";
import { describe, HttpError } from "../errors.ts";
import { attribute } from "../fence.ts";
import { mentionedPaths, viewFile } from "../files.ts";
import { forModel, MAX_INLINE_IMAGE, modelImage } from "../model-images.ts";
import { snippet } from "../projection.ts";
import { expandPromptTemplate, expandSkillCommand, unwrapSkill } from "../prompts.ts";
import { clientKey, ownRequest, requestFor } from "../requests.ts";
import { wantsTitle, writeTitle } from "../titles.ts";
import {
    type Attachment,
    type CommandsContext,
    type SubmitRequest,
    context,
    reportUnanswered,
} from "./shared.ts";
import { interrupt } from "./queue.ts";
import { failureOf, followFailure } from "./subagents.ts";

/** How many `@` mentioned files go along with a message, and how much of them. */
const MAX_MENTIONED = 10;
const MAX_MENTIONED_FILE = 100_000;
const MAX_MENTIONED_TOTAL = 300_000;
const IMAGE_MIME: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".heic": "image/heic",
    ".heif": "image/heif",
};

/**
 * Send a message to HADAL as `user`. With `via`, an assistant (Lantern) sends it for them: it is marked as sent through it,
 * and is theirs to pay for and steer, but not their own words (`requestFor`). Only server code passes `via`.
 */
export async function submit(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: SubmitRequest,
    via?: string,
    admission?: {
        beforeSubmit(): Promise<{ user: User; context: Context }>;
        afterSubmit(): void;
    },
): Promise<{ submissionId: SubmissionId; requestId: string }> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    // Lantern turned off takes nothing, from its person either: it would run without its rules, and be compacted without
    // its own summary (`pip-compact.ts`). What else goes to it (reports, schedules, watches) waits meanwhile.
    if (app.pip.ownerOf(id) !== undefined && !app.pip.available(user)) {
        throw new HttpError(409, "Lantern is turned off in Extensions.");
    }

    const conversation = await app.conversation(id);
    const typed = request.text.trim();
    // `/skill:name request` sends the skill with the request; `/name arguments`, HADAL's prompt template of that name.
    const expanded = typed.startsWith("/skill:")
        ? (expandSkillCommand(typed, app.skillCommands(id)) ?? typed)
        : typed.startsWith("/")
          ? (expandPromptTemplate(typed, app.promptTemplates(id)) ?? typed)
          : typed;
    // A value an extension hides (`host.hide`), pasted into the message, is never stored nor sent to the model.
    const text = app.hidden.replace(expanded, id);
    const attachments = request.attachments ?? [];

    if (text === "" && attachments.length === 0) {
        throw new HttpError(400, "Nothing to send");
    }

    const agent = await app.agentState(id);
    const model =
        agent?.model === undefined
            ? undefined
            : app.models.getModel(agent.model.provider, agent.model.modelId);

    if (model === undefined) {
        throw new HttpError(409, "Pick a model for this conversation first.");
    }

    app.spend.check(user, id);

    // Most were made ready as they were uploaded (`model-images.ts`); the rest are made side by
    // side, in their order.
    const images = model.input.includes("image")
        ? attachments.filter((file) => forModel(file.mime, file.size))
        : [];
    const made = await Promise.allSettled(images.map((file) => modelImage(file.path, file.mime)));
    // What differs between a file and the image the model gets goes on the file's line.
    const notes = new Map<Attachment, string>();

    made.forEach((result, index) => {
        if (result.status === "fulfilled" && result.value.note !== undefined) {
            notes.set(images[index]!, result.value.note);
        }
    });

    const lines = attachments.map((file) => {
        const note = notes.get(file);
        const line = `- ${file.path} (${file.name}, ${file.mime || "unknown type"}, ${file.size} bytes)`;

        return note === undefined ? line : `${line} ${note}`;
    });
    // The heading whole, with files alone too: what reads the message splits it there.
    const written = lines.length === 0 ? text : `${text}${ATTACHMENTS_HEADING}${lines.join("\n")}`;
    const body = ctx.api.messageText(user, via === undefined ? written : `[via ${via}] ${written}`);
    const about = aboutSession(ctx, id, user, request.about);
    const mentioned =
        request.inlineFiles === true
            ? await mentionedFiles(ctx, id, user, typed, model.input.includes("image"))
            : [];
    // A file's text that a message brings along hides what extensions hide (`host.hide`), as the message does.
    const parts: (TextContent | ImageContent)[] = [
        { type: "text", text: body },
        ...mentioned.map((part) =>
            part.type === "text" ? { ...part, text: app.hidden.replace(part.text, id) } : part,
        ),
        ...(about === undefined ? [] : [{ type: "text" as const, text: about }]),
    ];

    made.forEach((result, index) => {
        if (result.status === "fulfilled") {
            parts.push(result.value.image);
        } else {
            app.notice(
                "warning",
                `Could not attach ${images[index]!.name}: ${describe(result.reason)}`,
                id,
            );
        }
    });

    const content = parts.length === 1 ? body : parts;
    const requestId =
        via === undefined
            ? ownRequest(user.id, clientKey(request.requestId))
            : requestFor(user.id, clientKey(request.requestId));
    // A failed subagent's failure as the person writes to it: what their message comes to settles it.
    const failure = await failureOf(ctx, id);

    let submitContext = context;

    // Human extension starts acquire a short policy lease after preparation. Its context checks policy again
    // when durable admission reaches the mutation line, not just before it joins the queue.
    if (admission !== undefined) {
        const accepted = await admission.beforeSubmit();

        user = accepted.user;
        submitContext = accepted.context;
        submitContext.abortSignal?.throwIfAborted();
    }

    // A retry of a request finds its first submission: it is no new message, and no event goes out for it again.
    const known =
        app.pip.ownerOf(id) === undefined &&
        (await app.harness.commit((tx) => tx.submissionByRequest(id, requestId), context)) !==
            undefined;
    // Only a person's own message interrupts, never one sent for them (`via`). The same durable handoff as a
    // queued message's Interrupt keeps everything waiting, before it stops the run. Admission releases its lease
    // once that handoff is stored, not while the task stops the run and puts the messages back.
    const admitted = await (
        request.mode === "interrupt" && via === undefined
            ? interrupt(ctx, id, { content, requestId }, submitContext)
            : conversation
                  .submit(
                      {
                          type: "input",
                          content,
                          whenBusy: request.mode === "steer" ? "steer" : "followUp",
                          requestId,
                      },
                      submitContext,
                  )
                  .then((submission) => ({ submissionId: submission.id }))
    ).finally(() => admission?.afterSubmit());
    let submissionId: SubmissionId;

    if ("task" in admitted) {
        if (admitted.started) {
            await app.collab.activity(id, user, "interrupted the run");
        }

        await app.harness.waitForTask(admitted.task, context);
        const sent = await app.harness.commit(
            (tx) => tx.submissionByRequest(id, requestId),
            context,
        );

        if (sent === undefined) {
            throw new HttpError(409, "The Interrupt message could not be sent. Try again.");
        }

        submissionId = sent.id;
    } else {
        submissionId = admitted.submissionId;
    }

    const submission = (await app.harness.submission(submissionId, context))!;

    app.collab.setTyping(id, user, null);
    // The title comes from the message as it was stored: without hidden values.
    const titled = app.hidden.replace(typed, id);

    await touched(ctx, id, titled, text === titled ? undefined : text);
    reportUnanswered(ctx.app, id, submission.wait(context));

    if (failure !== undefined) {
        await followFailure(ctx, id, user, failure, requestId);
    }

    // For extensions (`host.on`): once for each message (two retries at once, too), never for Lantern's conversation,
    // which is its person's alone.
    if (app.pip.ownerOf(id) === undefined && !known && announce(ctx, submission.id)) {
        app.events.emit("message.sent", {
            conversationId: Number(id),
            by: user.id,
            submissionId: String(submission.id),
            text,
            ...(via === undefined ? {} : { via }),
        });
    }

    return { submissionId: submission.id, requestId };
}

/** Whether to send `message.sent` for a submission: once only, as far as this process knows. */
function announce(ctx: CommandsContext, submissionId: unknown): boolean {
    const key = String(submissionId);

    if (ctx.announced.has(key)) {
        return false;
    }

    ctx.announced.add(key);

    // The newest few hundred are enough: a retry comes within seconds.
    if (ctx.announced.size > 500) {
        ctx.announced.delete(ctx.announced.values().next().value!);
    }

    return true;
}

/**
 * For a message to Lantern that asks about a passage: which session it came from, for Lantern alone (`CONTEXT_BLOCK`). Only
 * a session its person may see, and never another Lantern; nothing for a message to anyone else.
 */
function aboutSession(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    about: SubmitRequest["about"],
): string | undefined {
    const app = ctx.app;

    if (about === undefined) {
        return undefined;
    }

    const session = typeof about === "object" && about !== null ? about.session : undefined;

    if (app.pip.ownerOf(id) === undefined) {
        throw new HttpError(400, "Only a message to Lantern says which session it is about");
    }

    if (typeof session !== "number" || !Number.isSafeInteger(session) || session <= 0) {
        throw new HttpError(400, "about.session must be a session's number");
    }

    const target = session as unknown as ConversationId;
    const meta = app.sessionMeta(target);

    if (meta === undefined || meta.pip !== undefined) {
        throw new HttpError(404, "There is no such session.");
    }

    app.requireSee(user, target);

    // Anyone in that session can name it: no invisible characters carry words past people to Lantern.
    const plain = (text: string, max: number) =>
        attribute(snippet(text.replace(/\p{Cf}/gu, "").replace(/\p{Cc}/gu, " "), max));
    const title = plain(app.hidden.replace(meta.title ?? "untitled", target), 120);
    const folder = plain(meta.cwd, 300);

    return [
        `${CONTEXT_BLOCK} session="${session}" title="${title}" folder="${folder}">`,
        `The quoted passage at the start of this message comes from HADAL's reply in session ${session}.`,
        "Read that session with session_read for more context when the question needs it.",
        "</pocket-context>",
    ].join("\n");
}

/**
 * The files a message mentions with `@`, for HADAL: text files as `<file>` blocks, as HADAL's terminal app sends files
 * given on its command line, and images as images when the model takes them. Only files this person may load
 * through the session; anything else stays a mention, which HADAL can read itself.
 */
async function mentionedFiles(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    text: string,
    images: boolean,
): Promise<(TextContent | ImageContent)[]> {
    const app = ctx.app;
    const parts: (TextContent | ImageContent)[] = [];
    let total = 0;

    for (const mention of mentionedPaths(text).slice(0, MAX_MENTIONED)) {
        let file: string | undefined;

        for (const candidate of mention.candidates) {
            try {
                const resolved = app.workspace.readableFile(user, id, candidate);

                if (statSync(resolved).isFile()) {
                    file = resolved;
                    break;
                }
            } catch {
                // Not there, or not this person's to load.
            }
        }

        if (file === undefined) {
            continue;
        }

        try {
            const mime = IMAGE_MIME[extname(file).toLowerCase()];

            if (mime !== undefined) {
                if (images && statSync(file).size <= MAX_INLINE_IMAGE) {
                    parts.push((await modelImage(file, mime)).image);
                }

                continue;
            }

            const view = await viewFile(file);

            if (view.kind !== "text" || total >= MAX_MENTIONED_TOTAL) {
                continue;
            }

            const room = Math.min(MAX_MENTIONED_FILE, MAX_MENTIONED_TOTAL - total);
            const content = view.text.slice(0, room);

            total += content.length;
            const cut =
                view.truncated || view.text.length > room
                    ? "\n… (the rest of the file is left out)"
                    : "";

            parts.push({
                type: "text",
                text: `${FILE_BLOCK}${file}">\n${content}${cut}\n</file>`,
            });
        } catch (error) {
            app.notice("warning", `Could not send ${mention.written}: ${describe(error)}`, id);
        }
    }

    return parts;
}

/** A message to HADAL as the model gets it: with more than one person on this server, it says who is talking. */
export function messageText(ctx: CommandsContext, user: Pick<User, "name">, text: string): string {
    return ctx.app.config.users.length > 1
        ? `[from: ${user.name.replace(/[[\]]/g, "")}] ${text}`
        : text;
}

/**
 * A session just got a message: it moves up the list, and its first message names it. A long first message gets a
 * short title written for it afterwards (`titles.ts`), and so does a command (`/skill:name`, a prompt template),
 * whose name says little: written from the command and what it `expanded` to, which says what it asks (a skill's
 * instructions without the paths of its files, which would pull the title toward a folder's name).
 */
async function touched(
    ctx: CommandsContext,
    id: ConversationId,
    text: string,
    expanded?: string,
): Promise<void> {
    if (ctx.app.sessionMeta(id) === undefined) {
        return;
    }

    let provisional: string | undefined;

    await ctx.app.harness.commit(async (tx) => {
        const meta = (await tx.doc(SessionsDoc)).items[String(id)];

        if (meta === undefined) {
            return;
        }

        (await tx.doc(SessionActivityDoc, id)).at = Date.now();

        if (meta.title === undefined && text !== "") {
            meta.title = provisional = text.replace(/\s+/g, " ").slice(0, 80);
        }
    }, context);

    if (provisional !== undefined && (expanded !== undefined || wantsTitle(text))) {
        void writeTitle(
            ctx.app,
            id,
            expanded === undefined ? text : `${text}\n\n${unwrapSkill(expanded)}`,
            provisional,
        );
    }
}

/**
 * A line in the transcript about something a person did that HADAL should know about, such as undoing a file's
 * changes. HADAL gets it too, with its next message; while HADAL works, it waits for a place in the conversation.
 */
export async function note(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    text: string,
): Promise<void> {
    const conversation = await ctx.app.conversation(id);
    const model = [
        {
            role: "user" as const,
            content: [{ type: "text" as const, text: `[note] ${user.name} ${text}` }],
            timestamp: Date.now(),
        },
    ];

    // The person's, as their messages are: HADAL works for them from there.
    await conversation.submit(
        {
            type: "write",
            entry: { kind: NOTE_ENTRY, data: { text, by: user.id, name: user.name }, model },
            requestId: ownRequest(user.id, `note-${randomUUID()}`),
        },
        context,
    );
}
