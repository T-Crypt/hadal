// Wiring of the model profiles into the running server: loop guard, read economy, tool repair, subagent thinking
// defaults and fork policy, and the append-only prompt tail. The owner table maps each faux model to a profile.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, test } from "node:test";
import type { FauxResponseStep, Message } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";
import type { ContextView, ConversationId, JsonObject } from "@earendil-works/pi-durable";
import {
    type App,
    cleanUp,
    context,
    lastText,
    loadTools,
    openApp,
    owner,
    root,
    say,
    until,
    work,
} from "./helpers.ts";
import { hashLine } from "../src/server/anchored-edit.ts";
import { SubagentsDoc } from "../src/server/docs.ts";

const dataDir = join(root, "profiles-wiring");
const profilesFile = join(dataDir, "profiles", "table.json");

const table = (tailNote: string) => ({
    profiles: {
        loop2: { extends: "default", loopGuard: { repeats: 2 } },
        read3: {
            extends: "default",
            read: { limit: 3, outlineLineBudget: 4, outlineByteBudget: 1000 },
        },
        strict: { extends: "default", toolRepair: "strict" },
        think: { extends: "default", thinking: { roles: { review: "high" } } },
        "fork-deny": { extends: "default", fork: "denied" },
        "fork-pref": { extends: "default", fork: "preferred" },
        tail: {
            extends: "default",
            promptTail: { mode: "append-only", note: tailNote },
        },
        anchor: { extends: "default", editStyle: "anchored" },
    },
    models: {
        "faux/anchor-model": { profile: "anchor" },
        "faux/loop-model": { profile: "loop2" },
        "faux/read-model": { profile: "read3" },
        "faux/strict-model": { profile: "strict" },
        "faux/think-model": { profile: "think" },
        "faux/fork-deny": { profile: "fork-deny" },
        "faux/fork-pref": { profile: "fork-pref" },
        "faux/tail-model": { profile: "tail" },
    },
});

const textOf = (content: Message["content"]): string =>
    typeof content === "string"
        ? content
        : content
              .map((block) =>
                  block.type === "text"
                      ? (block.text ?? "")
                      : block.type === "toolCall"
                        ? JSON.stringify({ name: block.name, arguments: block.arguments })
                        : "",
              )
              .join("\n");

const resultsOf = async (app: App, id: ConversationId) => {
    const view = (await (await app.harness.conversation(id, context))!.context(
        context,
    )) as ContextView;

    return view.messages.filter(
        (message): message is Extract<Message, { role: "toolResult" }> =>
            message.role === "toolResult",
    );
};

const call = (name: string, args: JsonObject) =>
    fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });

const readFile = (name: string, lines: number) => {
    const path = join(work, name);

    writeFileSync(
        path,
        Array.from({ length: lines }, (_, index) => `line ${index + 1}`).join("\n") + "\n",
    );

    return path;
};

let app: App;
let lines: string[] = [];

const route: FauxResponseStep = (request, _options, _state, model) => {
    const { role, text } = lastText(request as never);
    const modelId = model.id;

    if (role === "toolResult") {
        if (modelId === "loop-model" && !text.includes("blocked")) {
            return call("bash", { command: "false" });
        }

        if (modelId === "anchor-model") {
            if (text.includes("Successfully replaced")) {
                return fauxAssistantMessage([fauxText("done")]);
            }

            const path = join(work, "anchored-profile.txt");

            return call("edit", {
                path,
                edits: [{ line: "beta", hash: hashLine("beta"), replacement: "beta two" }],
            });
        }

        return fauxAssistantMessage([fauxText("done")]);
    }

    if (text === "check") {
        return fauxAssistantMessage([fauxText("reviewed")]);
    }

    if (text.startsWith("[forked subagent")) {
        return fauxAssistantMessage([fauxText("forked done")]);
    }

    if (text === "task") {
        return fauxAssistantMessage([fauxText("fresh done")]);
    }

    lines.push(`${modelId}:${text}`);

    if (text.startsWith("loop")) {
        return call("bash", { command: "false" });
    }

    if (text === "anchored") {
        return call("read", { path: join(work, "anchored-profile.txt") });
    }

    if (text.startsWith("read ")) {
        return call("read", { path: text.slice("read ".length).trim() });
    }

    if (text.startsWith("readlimit ")) {
        const rest = text.slice("readlimit ".length).trim();
        const slash = rest.lastIndexOf(" ");

        return call("read", { path: rest.slice(0, slash), limit: Number(rest.slice(slash + 1)) });
    }

    if (text === "repair") {
        const path = join(work, "repair.txt");

        writeFileSync(path, "first\nsecond\n");

        return fauxAssistantMessage(
            [fauxToolCall("read", JSON.stringify({ path, limit: 1 }) as never)],
            { stopReason: "toolUse" },
        );
    }

    if (text.startsWith("spawn ")) {
        return call("subagent", {
            action: "spawn",
            name: "rev",
            agent: "review",
            message: "check",
            wait: true,
            ...(text.endsWith(" low") ? { thinking: "low" } : {}),
        });
    }

    if (text === "fork deny") {
        return call("subagent", {
            action: "spawn",
            name: "f1",
            message: "task",
            fork: true,
        });
    }

    if (text === "fork pref") {
        return call("subagent", { action: "spawn", name: "f2", message: "task" });
    }

    if (text === "fork pref no") {
        return call("subagent", {
            action: "spawn",
            name: "f3",
            message: "task",
            fork: false,
        });
    }

    return fauxAssistantMessage([fauxText(`ok: ${text}`)]);
};

before(async () => {
    mkdirSync(join(dataDir, "profiles"), { recursive: true });
    mkdirSync(join(dataDir, "agents"), { recursive: true });
    writeFileSync(profilesFile, `${JSON.stringify(table("TAIL A"), null, 2)}\n`);
    writeFileSync(
        join(dataDir, "agents", "review.md"),
        "---\ndescription: Reviews work.\ntools: read\n---\nYou are the reviewer. Report findings.\n",
    );

    const faux = fauxProvider({
        tokensPerSecond: 2000,
        models: [
            { id: "faux-1" },
            { id: "faux-2" },
            { id: "loop-model" },
            { id: "read-model" },
            { id: "strict-model" },
            { id: "think-model", reasoning: true },
            { id: "fork-deny" },
            { id: "fork-pref" },
            { id: "tail-model" },
            { id: "anchor-model" },
        ],
    });

    faux.setResponses(Array.from({ length: 1000 }, () => route));
    app = await openApp(faux as never, dataDir);
    app.config.lastModel ??= { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
});

afterEach(() => {
    app?.setExtensionSettings(owner(app), "anchored-edit", { style: null });
});

after(async () => {
    await app?.close();
    cleanUp();
});

async function sessionOn(modelId: string, thinkingLevel = "off"): Promise<ConversationId> {
    const { id } = await app.commands.createSession(owner(app), { cwd: work });

    await app.commands.configure(id, owner(app), {
        model: { provider: "faux", modelId },
        thinkingLevel,
    });
    await loadTools(app, id, "subagent");

    return id;
}

test("the host reports the selected profile, source, reason and facts for a model", () => {
    const selected = app.profileFor("faux/read-model");

    assert.equal(selected.name, "read3");
    assert.equal(selected.source, "override");
    assert.match(selected.reason, /model override for faux\/read-model/);
    assert.equal(selected.facts.spec, "faux/read-model");
    assert.equal(selected.profile.read.limit, 3);
});

test("loop guard repeats from the profile block the second identical call instead of the third", async () => {
    const id = await sessionOn("loop-model");

    await say(app, id, "loop");
    const results = await resultsOf(app, id);

    assert.equal(results.length, 2);
    assert.equal(results[0]!.isError, true);
    assert.match(textOf(results[1]!.content), /blocked: you already ran bash/);
});

test("read economy takes the profile's line limit and outline budgets, while an explicit limit wins", async () => {
    const id = await sessionOn("read-model");
    const path = readFile("profiles-read.ts", 12);

    await say(app, id, `read ${path}`);
    const first = await resultsOf(app, id);

    assert.equal(first.length, 1);
    const limited = textOf(first[0]!.content);

    assert.match(limited, /line 3/);
    assert.doesNotMatch(limited, /line 4/);
    assert.match(limited, /The rest of this file, lines 4–13/);
    assert.match(limited, /budget stops at line/);
    assert.match(limited, /offset: 4 and a limit/);

    const next = await sessionOn("read-model");

    await say(app, next, `readlimit ${path} 8`);
    const explicit = textOf((await resultsOf(app, next))[0]!.content);

    assert.match(explicit, /line 8/);
    assert.doesNotMatch(explicit, /line 9/);
});

test("a profile editStyle anchored selects anchored read/edit, and explicit module exact wins", async () => {
    const path = join(work, "anchored-profile.txt");

    writeFileSync(path, "alpha\nbeta\n");

    const id = await sessionOn("anchor-model");
    const agent = await (await app.conversation(id)).agent(context);
    const edit = agent.tools.find((tool) => tool.name === "edit")!;
    const read = agent.tools.find((tool) => tool.name === "read")!;

    assert.match(read.description, /When anchored edit style is active/);
    assert.match(edit.description, /When anchored edit style is active/);
    assert.ok(
        (await app.profileFor("faux/anchor-model")).profile.editStyle === "anchored",
        "the model selects the anchored profile",
    );

    await say(app, id, "anchored");
    const results = await resultsOf(app, id);

    assert.equal(results.length, 2);
    assert.equal(
        textOf(results[0]!.content),
        `1#${hashLine("alpha")}|alpha\n2#${hashLine("beta")}|beta\n`,
    );
    assert.equal(results[1]!.isError, false, textOf(results[1]!.content));
    assert.match(textOf(results[1]!.content), /Successfully replaced 1 block\(s\)/);
    assert.equal(readFileSync(path, "utf8"), "alpha\nbeta two\n");

    // The module's own setting is an explicit override: exact wins over the anchored profile.
    app.setExtensionSettings(owner(app), "anchored-edit", { style: "exact" });

    const exactId = await sessionOn("anchor-model");
    const exactAgent = await (await app.conversation(exactId)).agent(context);
    const exactEdit = exactAgent.tools.find((tool) => tool.name === "edit")!;

    assert.match(exactEdit.description, /exact text replacement/);
    assert.equal(exactEdit.description.includes("When anchored edit style is active"), false);
    assert.equal((await resultsOf(app, exactId)).length, 0);
    app.setExtensionSettings(owner(app), "anchored-edit", { style: null });
});

test("tool repair is lenient by default and strict refuses a call that needed repair", async () => {
    const lenient = await sessionOn("faux-1");

    await say(app, lenient, "repair");
    const ok = await resultsOf(app, lenient);

    assert.equal(ok.length, 1);
    assert.equal(ok[0]!.isError, false);
    assert.match(textOf(ok[0]!.content), /first/);

    const strict = await sessionOn("strict-model");

    await say(app, strict, "repair");
    const refused = await resultsOf(app, strict);

    assert.equal(refused.length, 1);
    assert.equal(refused[0]!.isError, true);
    assert.match(textOf(refused[0]!.content), /strict tool repair/);
    assert.match(textOf(refused[0]!.content), /needed repair/);
});

test("subagent thinking defaults come from the profile role only when the definition leaves thinking out", async () => {
    const id = await sessionOn("think-model", "high");

    await say(app, id, "spawn review");
    let child: ConversationId | undefined;

    await until(async () => {
        child = (await app.harness.snapshot(SubagentsDoc, id, context))?.agents.rev?.conversationId;

        return child !== undefined;
    }, "the profile thinking default child");

    assert.equal((await app.agentState(child!))?.thinkingLevel, "high");

    const explicit = await sessionOn("think-model", "high");

    await say(app, explicit, "spawn review low");
    let lowChild: ConversationId | undefined;

    await until(async () => {
        lowChild = (await app.harness.snapshot(SubagentsDoc, explicit, context))?.agents.rev
            ?.conversationId;

        return lowChild !== undefined;
    }, "the explicit thinking child");

    assert.equal((await app.agentState(lowChild!))?.thinkingLevel, "low");
});

test("fork policy: denied refuses fork true, preferred forks a plain spawn, explicit fork false stays fresh", async () => {
    const denied = await sessionOn("fork-deny");

    await say(app, denied, "fork deny");
    const refused = await resultsOf(app, denied);

    assert.equal(refused.length, 1);
    assert.match(textOf(refused[0]!.content), /does not allow forked subagents/);
    assert.equal((await app.harness.snapshot(SubagentsDoc, denied, context))?.agents.f1, undefined);

    const preferred = await sessionOn("fork-pref");

    await say(app, preferred, "fork pref");
    let forked: ConversationId | undefined;

    await until(async () => {
        forked = (await app.harness.snapshot(SubagentsDoc, preferred, context))?.agents.f2
            ?.conversationId;

        return forked !== undefined && !app.isBusy(forked);
    }, "the preferred fork child");

    const forkedMessages = (
        await (await app.harness.conversation(forked!, context))!.context(context)
    ).messages
        .map((message) => textOf(message.content))
        .join("\n");

    assert.match(forkedMessages, /\[forked subagent "f2"\]/);
    assert.match(forkedMessages, /fork pref/, "the fork carries the parent context");

    await say(app, preferred, "fork pref no");
    let fresh: ConversationId | undefined;

    await until(async () => {
        fresh = (await app.harness.snapshot(SubagentsDoc, preferred, context))?.agents.f3
            ?.conversationId;

        return fresh !== undefined && !app.isBusy(fresh);
    }, "the explicit no-fork child");

    const freshMessages = (
        await (await app.harness.conversation(fresh!, context))!.context(context)
    ).messages
        .map((message) => textOf(message.content))
        .join("\n");

    assert.doesNotMatch(freshMessages, /\[forked subagent/);
});

test("the profile prompt tail changes only the last section, keeping the stable prefix intact", async () => {
    const id = await sessionOn("tail-model");

    await say(app, id, "tail first");
    const firstView = await (await app.harness.conversation(id, context))!.context(context);
    const first = getCurrentSystemMessage(firstView.messages)!;
    const firstSections = first.sections ?? {};
    const firstKeys = Object.keys(firstSections);

    assert.ok(firstKeys.indexOf("today") >= firstKeys.length - 2);
    assert.ok(firstSections.today?.includes("TAIL A"), firstSections.today ?? "");
    assert.doesNotMatch(firstSections.today ?? "", /TAIL B/);

    // Edit the owner profile file: the next request takes TAIL B without a restart.
    writeFileSync(profilesFile, `${JSON.stringify(table("TAIL B"), null, 2)}\n`);

    await say(app, id, "tail second");
    const secondView = await (await app.harness.conversation(id, context))!.context(context);
    const secondSections = getCurrentSystemMessage(secondView.messages)!.sections ?? {};
    const secondKeys = Object.keys(secondSections);

    assert.deepEqual(secondKeys, firstKeys);
    assert.ok(secondSections.today?.includes("TAIL B"), secondSections.today ?? "");

    const firstToday = firstSections.today ?? "";
    const secondToday = secondSections.today ?? "";
    const firstTail = firstToday.indexOf("TAIL A");
    const secondTail = secondToday.indexOf("TAIL B");

    assert.ok(firstTail > 0 && secondTail > 0);
    assert.equal(
        firstToday.slice(0, firstTail),
        secondToday.slice(0, secondTail),
        "everything before the tail stays byte-identical",
    );
    assert.equal(
        firstToday.slice(firstTail + "TAIL A".length),
        secondToday.slice(secondTail + "TAIL B".length),
        "the tail is the last bytes of the section",
    );

    const withoutToday = (sections: Record<string, string | null>) =>
        Object.fromEntries(Object.entries(sections).filter(([key]) => key !== "today"));

    assert.deepEqual(withoutToday(secondSections), withoutToday(firstSections));
    assert.ok((firstKeys.indexOf("today") ?? 0) >= firstKeys.length - 2);
});
