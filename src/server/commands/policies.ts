/**
 * What a session runs as and what it may do: subagent models, routers, plan mode, and browser use.
 */
import { randomUUID } from "node:crypto";
import type { AgentChange, ConversationId, SubmissionId } from "@earendil-works/pi-durable";
import type { User } from "../config.ts";
import { BrowserUseDoc, PlanDoc, RouterDoc, SubagentPolicyDoc, SubagentsDoc } from "../docs.ts";
import { describe, HttpError } from "../errors.ts";
import { SUBAGENT_MODES, type SubagentMode } from "../subagent-policy.ts";
import { type CommandsContext, context } from "./shared.ts";

/** The extension that makes plan mode block changes; without it, plan mode would do nothing. */
const PLAN_EXTENSION = "pocket-plan";
/** What HADAL is told when someone approves its plan. */
const PLAN_APPROVED = "The plan is approved. Go ahead and carry it out.";

/**
 * Which models a session's subagents may run on besides its own (`subagent-policy.ts`): `auto`, `own`, `local`, or
 * `custom` with `models` (`provider/modelId`). Set for a whole session, by someone who may steer it.
 */
export async function setSubagents(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    request: { mode?: unknown; models?: unknown },
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    const { mode, models } = request;

    if (typeof mode !== "string" || !(SUBAGENT_MODES as readonly string[]).includes(mode)) {
        throw new HttpError(400, `mode must be one of ${SUBAGENT_MODES.join(", ")}`);
    }

    if (app.parentOf(id) !== undefined) {
        throw new HttpError(
            400,
            "Subagents' models are set for the whole session, in its main conversation.",
        );
    }

    let chosen: string[] | undefined;

    if (mode === "custom") {
        if (!Array.isArray(models) || models.some((each) => typeof each !== "string")) {
            throw new HttpError(400, "models must be a list of provider/modelId");
        }

        chosen = [];

        for (const spec of models as string[]) {
            try {
                const ref = app.resolveModelSpec(spec);

                chosen.push(`${ref.provider}/${ref.modelId}`);
            } catch (error) {
                throw new HttpError(400, describe(error));
            }
        }

        chosen = [...new Set(chosen)];
    }

    const changed = await app.harness.commit(async (tx) => {
        const policy = await tx.doc(SubagentPolicyDoc, id);

        if (
            policy.mode === mode &&
            JSON.stringify(policy.models ?? []) === JSON.stringify(chosen ?? [])
        ) {
            return false;
        }

        policy.mode = mode as SubagentMode;

        if (chosen === undefined) {
            delete policy.models;
        } else {
            policy.models = chosen;
        }

        policy.by = user.id;
        policy.at = Date.now();

        return true;
    }, context);

    if (changed) {
        await app.collab.activity(
            id,
            user,
            mode === "custom"
                ? `let subagents run on ${chosen!.length === 0 ? "this session's model only" : chosen!.join(", ")}`
                : `set subagents to ${mode}`,
        );
    }
}

/**
 * A router saved again: every session running as it takes its model and thinking level now, as picking it would
 * have. Without this a session picked before its router had a model kept whatever it ran on, while its stages ran
 * on the router's. A session the saver may not drive is left as it is.
 */
export async function followRouter(
    ctx: CommandsContext,
    user: User,
    routerId: string,
): Promise<void> {
    const app = ctx.app;

    for (const key of Object.keys(app.sessionCatalogue())) {
        const id = Number(key) as unknown as ConversationId;

        if ((await app.harness.snapshot(RouterDoc, id, context))?.router !== routerId) {
            continue;
        }

        try {
            await ctx.api.setRouter(id, user, routerId);
        } catch {
            // Not this person's to change: it runs as the router with its own model until picked again.
        }
    }
}

/**
 * Run a session as a router (`routers.ts`), or as a plain session again (`router` null): its model becomes the
 * router's, and its prompt and stage models come with it. Set for a whole session.
 */
export async function setRouter(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    router: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (app.parentOf(id) !== undefined) {
        throw new HttpError(
            400,
            "A router is set for the whole session, in its main conversation.",
        );
    }

    if (router !== null && typeof router !== "string") {
        throw new HttpError(400, "router must be a router's id, or null");
    }

    const chosen =
        router === null ? undefined : app.routers(true).find((each) => each.id === router);

    if (router !== null && chosen === undefined) {
        throw new HttpError(404, `No router named ${String(router)}`);
    }

    // A router with no model here (a detected one whose model this machine does not serve) keeps the session's.
    const slash = chosen?.model.indexOf("/") ?? -1;

    if (chosen !== undefined && slash > 0) {
        await ctx.api.configure(id, user, {
            model: {
                provider: chosen.model.slice(0, slash),
                modelId: chosen.model.slice(slash + 1),
            },
            ...(chosen.thinking === undefined ? {} : { thinkingLevel: chosen.thinking }),
        });
    }

    const changed = await app.harness.commit(async (tx) => {
        const doc = await tx.doc(RouterDoc, id);

        if (doc.router === chosen?.id) {
            return false;
        }

        if (chosen === undefined) {
            delete doc.router;
        } else {
            doc.router = chosen.id;
        }

        doc.by = user.id;
        doc.at = Date.now();

        return true;
    }, context);

    // A router spawns its stages at once: its session has the subagent tool, which other sessions load by a
    // search (`tool-search.ts`).
    if (chosen !== undefined) {
        await (
            await app.conversation(id)
        ).configure({ modelTools: { remove: [], add: [{ name: "subagent" }] } } as never, context);
    }

    if (changed) {
        await app.collab.activity(
            id,
            user,
            chosen === undefined
                ? "stopped running as a router"
                : `runs as the router ${chosen.label}`,
        );
    }
}

/** Turn plan mode on or off: while it is on, HADAL reads and proposes a plan, and anything that changes something is blocked. */
export async function setPlan(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    on: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (typeof on !== "boolean") {
        throw new HttpError(400, "on must be true or false");
    }

    requireSession(ctx, id);

    if (on && !app.loader.extensionNames().includes(PLAN_EXTENSION)) {
        throw new HttpError(409, "Plan mode is turned off in Extensions.");
    }

    if (await switchPlan(ctx, id, user, on)) {
        await app.collab.activity(id, user, on ? "turned on plan mode" : "turned off plan mode");
    }
}

/**
 * Let HADAL use the browser in this session, or stop it. The browser tool is offered to the model only while this is
 * on (it is deferred: `extensions/browser.ts`), so a session that does not browse carries none of its schema or
 * guide. People use the Browser panel either way.
 */
export async function setBrowserUse(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    on: unknown,
): Promise<void> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);

    if (typeof on !== "boolean") {
        throw new HttpError(400, "on must be true or false");
    }

    if (on && !app.browserOn()) {
        throw new HttpError(409, "The browser is turned off in Extensions.");
    }

    const changed = await app.harness.commit(async (tx) => {
        const use = await tx.doc(BrowserUseDoc, id);

        if (use.on === on) {
            return false;
        }

        use.on = on;
        use.by = user.id;
        use.at = Date.now();

        return true;
    }, context);

    await offerBrowser(ctx, id, on);

    if (changed) {
        await app.collab.activity(
            id,
            user,
            on ? "let HADAL use the browser" : "stopped HADAL from using the browser",
        );
    }
}

/**
 * Add the browser tool to the tools this conversation offers its model, or take it out, keeping the rest of the
 * conversation's tool filter as it is (`AgentState.modelTools` holds names; a change takes registrations).
 */
async function offerBrowser(ctx: CommandsContext, id: ConversationId, on: boolean): Promise<void> {
    const app = ctx.app;
    const browser = app.toolNamed("browser");

    if (browser === undefined) {
        return;
    }

    const current = (await app.agentState(id))?.modelTools;
    const tools = (names: readonly string[]) =>
        names.flatMap((name) => {
            const tool = name === "browser" ? browser : app.toolNamed(name);

            return tool === undefined ? [] : [tool];
        });
    const toggled = (names: readonly string[]) =>
        on
            ? [...names.filter((name) => name !== "browser"), "browser"]
            : names.filter((name) => name !== "browser");

    let change: AgentChange["modelTools"];

    if (Array.isArray(current)) {
        change = tools(toggled(current));
    } else {
        const add = toggled(current?.add ?? []);
        const remove = (current?.remove ?? []).filter((name) => name !== "browser");

        change =
            add.length === 0 && remove.length === 0
                ? null
                : {
                      ...(add.length === 0 ? {} : { add: tools(add) }),
                      ...(remove.length === 0 ? {} : { remove: tools(remove) }),
                  };
    }

    await (await app.conversation(id)).configure({ modelTools: change }, context);
}

/** Approve HADAL's plan: plan mode goes off, and HADAL is told to carry the plan out. */
export async function approvePlan(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
): Promise<{ submissionId: SubmissionId }> {
    const app = ctx.app;

    app.requireSee(user, id);
    await app.requireDriver(id, user);
    requireSession(ctx, id);

    if (!(await switchPlan(ctx, id, user, false))) {
        throw new HttpError(409, "Plan mode is not on.");
    }

    await app.collab.activity(id, user, "approved the plan");

    return ctx.api.submit(id, user, { text: PLAN_APPROVED, requestId: randomUUID() });
}

/** Plan mode is set for a whole session, not for one of its subagents. */
function requireSession(ctx: CommandsContext, id: ConversationId): void {
    if (ctx.app.parentOf(id) !== undefined) {
        throw new HttpError(
            400,
            "Plan mode is set for the whole session, in its main conversation.",
        );
    }
}

/** Set plan mode for a session and the subagents under it; true when that changed it. */
function switchPlan(
    ctx: CommandsContext,
    id: ConversationId,
    user: User,
    on: boolean,
): Promise<boolean> {
    return ctx.app.harness.commit(async (tx) => {
        if ((await tx.doc(PlanDoc, id)).on === on) {
            return false;
        }

        // Subagents follow their session: one already at work stops changing things too.
        const conversations = [id];

        for (let index = 0; index < conversations.length; index++) {
            for (const agent of Object.values(
                (await tx.doc(SubagentsDoc, conversations[index]!)).agents,
            )) {
                conversations.push(agent.conversationId);
            }
        }

        const at = Date.now();

        for (const each of conversations) {
            Object.assign(await tx.doc(PlanDoc, each), { on, by: user.id, at });
        }

        return true;
    }, context);
}
