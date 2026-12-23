// `hadal acp`: the real protocol process over stdin/stdout against an in-process HADAL server with a scripted model.
// No cloud or network: the scripted provider is local and the server listens on loopback.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test } from "node:test";
import type { FauxResponseFactory, FauxResponseStep } from "@earendil-works/pi-ai";
import {
    fauxAssistantMessage,
    fauxProvider,
    fauxText,
    fauxThinking,
    fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { type App, cleanUp, context, lastText, openApp, root, until, work } from "./helpers.ts";
import { createHandler } from "../src/server/http.ts";

const BIN = fileURLToPath(new URL("../bin/hadal.js", import.meta.url));

interface RpcMessage {
    jsonrpc?: string;
    id?: string | number | null;
    method?: string;
    params?: unknown;
    result?: unknown;
    error?: { code: number; message: string; data?: unknown };
}

interface PermissionRequest {
    id: string | number | null;
    method: string;
    params: {
        sessionId: string;
        toolCall: Record<string, unknown>;
        options: { optionId: string; name: string; kind: string }[];
    };
}

let app: App;
let server: Server;
let url: string;

function echoReply(request: Parameters<FauxResponseFactory>[0]) {
    const { text } = lastText(request as never);

    return fauxAssistantMessage([fauxText(`echo: ${text}`)]);
}

const defaultHandler: FauxResponseFactory = (request) => echoReply(request);
let handler: FauxResponseFactory = defaultHandler;

function modelWith(tokensPerSecond: number) {
    const faux = fauxProvider({
        tokensPerSecond,
        models: [{ id: "faux-1", reasoning: true }, { id: "faux-2" }],
    });

    faux.setResponses(
        Array.from(
            { length: 1000 },
            () =>
                ((request, options, state, model) =>
                    handler(request, options, state, model)) as FauxResponseStep,
        ),
    );

    return faux;
}

class AcpClient {
    readonly child: ChildProcess;
    readonly lines: string[] = [];
    readonly messages: RpcMessage[] = [];
    readonly notifications: { method: string; params: unknown }[] = [];
    readonly serverRequests: PermissionRequest[] = [];
    readonly parseErrors: string[] = [];
    stderr = "";
    readonly exited: Promise<number | null>;
    onServerRequest: ((request: PermissionRequest) => unknown) | undefined;
    #buffer = "";
    #nextId = 1;
    #pending = new Map<
        string | number | null,
        {
            resolve(message: RpcMessage): void;
            reject(error: Error): void;
        }
    >();

    constructor() {
        this.child = spawn(
            process.execPath,
            [BIN, "acp", "--server", url, "--token", app.config.ownerToken, "--no-start"],
            { env: { ...process.env, NO_COLOR: "1" } },
        );
        this.child.stderr?.on("data", (chunk: Buffer) => {
            this.stderr += String(chunk);
        });
        this.child.stdout?.on("data", (chunk: Buffer) => {
            this.#feed(String(chunk));
        });
        this.exited = new Promise((resolve) => {
            this.child.on("close", (code) => {
                for (const pending of this.#pending.values()) {
                    pending.reject(new Error("ACP process closed"));
                }

                this.#pending.clear();
                resolve(code);
            });
        });
    }

    #feed(text: string): void {
        this.#buffer += text;

        for (;;) {
            const end = this.#buffer.indexOf("\n");

            if (end === -1) {
                return;
            }

            const line = this.#buffer.slice(0, end);

            this.#buffer = this.#buffer.slice(end + 1);
            this.lines.push(line);

            let message: RpcMessage;

            try {
                message = JSON.parse(line) as RpcMessage;
            } catch {
                this.parseErrors.push(line);

                continue;
            }

            this.messages.push(message);

            if (typeof message.method === "string") {
                if ("id" in message) {
                    const request = {
                        id: message.id ?? null,
                        method: message.method,
                        params: message.params as PermissionRequest["params"],
                    };

                    this.serverRequests.push(request);

                    if (this.onServerRequest !== undefined) {
                        const answer = this.onServerRequest(request);

                        void Promise.resolve(answer).then(
                            (result) =>
                                this.#write({
                                    jsonrpc: "2.0",
                                    id: request.id,
                                    result,
                                }),
                            (error: unknown) =>
                                this.#write({
                                    jsonrpc: "2.0",
                                    id: request.id,
                                    error: {
                                        code: -32603,
                                        message:
                                            error instanceof Error ? error.message : String(error),
                                    },
                                }),
                        );
                    }
                } else {
                    this.notifications.push({ method: message.method, params: message.params });
                }

                continue;
            }

            if ("id" in message) {
                const key = message.id ?? null;
                const pending = this.#pending.get(key);

                if (pending !== undefined) {
                    this.#pending.delete(key);
                    pending.resolve(message);
                }
            }
        }
    }

    #write(message: unknown): void {
        if (this.child.stdin !== null && !this.child.stdin.destroyed) {
            this.child.stdin.write(`${JSON.stringify(message)}\n`);
        }
    }

    writeRaw(text: string): void {
        this.child.stdin?.write(text);
    }

    request(method: string, params?: unknown, timeoutMs = 20_000): Promise<RpcMessage> {
        const id = this.#nextId++;

        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.#pending.delete(id);
                reject(new Error(`timed out waiting for ${method} (${timeoutMs}ms)`));
            }, timeoutMs);

            this.#pending.set(id, {
                resolve: (message) => {
                    clearTimeout(timer);
                    resolve(message);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            this.#write({
                jsonrpc: "2.0",
                id,
                method,
                ...(params === undefined ? {} : { params }),
            });
        });
    }

    async result<T>(method: string, params?: unknown, timeoutMs?: number): Promise<T> {
        const message = await this.request(method, params, timeoutMs);

        if (message.error !== undefined) {
            throw new Error(`${method} failed: ${JSON.stringify(message.error)}`);
        }

        return message.result as T;
    }

    async error(
        method: string,
        params?: unknown,
    ): Promise<{ code: number; message: string; data?: unknown }> {
        const message = await this.request(method, params);
        const error = message.error;

        assert.ok(error, `${method} should return an error`);
        assert.equal(message.result, undefined);

        return error;
    }

    notify(method: string, params?: unknown): void {
        this.#write({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
    }

    async initialize(protocolVersion = 1): Promise<Record<string, unknown>> {
        return this.result("initialize", {
            protocolVersion,
            clientCapabilities: {},
            clientInfo: { name: "hadal-test", version: "1.0.0" },
        });
    }

    async newSession(cwd = work): Promise<string> {
        const made = await this.result<{ sessionId: string }>("session/new", {
            cwd,
            mcpServers: [],
        });

        return made.sessionId;
    }

    prompt(sessionId: string, text: string, timeoutMs = 20_000): Promise<RpcMessage> {
        return this.request(
            "session/prompt",
            { sessionId, prompt: [{ type: "text", text }] },
            timeoutMs,
        );
    }

    updates(sessionId?: string): Record<string, unknown>[] {
        return this.notifications
            .filter(
                (event) =>
                    event.method === "session/update" &&
                    (sessionId === undefined ||
                        (event.params as { sessionId?: string }).sessionId === sessionId),
            )
            .map((event) => (event.params as { update: Record<string, unknown> }).update);
    }

    respondPermission(id: string | number | null, optionId: "allow" | "deny"): void {
        this.#write({
            jsonrpc: "2.0",
            id,
            result: { outcome: { outcome: "selected", optionId } },
        });
    }

    async stop(assertClean = true): Promise<number | null> {
        if (this.child.exitCode === null) {
            this.child.stdin?.end();
            let timer: NodeJS.Timeout | undefined;

            await Promise.race([
                this.exited,
                new Promise<void>((resolve) => {
                    timer = setTimeout(() => {
                        this.child.kill("SIGKILL");
                        resolve();
                    }, 5000);
                }),
            ]);

            if (timer !== undefined) {
                clearTimeout(timer);
            }

            if (this.child.exitCode === null) {
                await this.exited;
            }
        }

        if (assertClean) {
            assert.deepEqual(this.parseErrors, [], "stdout carries only JSON protocol lines");

            for (const message of this.messages) {
                assert.equal(message.jsonrpc, "2.0");
            }

            assert.ok(
                !this.lines.join("\n").includes(app.config.ownerToken),
                "the token never reaches stdout",
            );
            assert.ok(
                !this.stderr.includes(app.config.ownerToken),
                "the token never reaches stderr",
            );
        }

        return this.child.exitCode;
    }
}

function assertClean(client: AcpClient): void {
    assert.deepEqual(client.parseErrors, [], "stdout carries only JSON protocol lines");

    for (const message of client.messages) {
        assert.equal(message.jsonrpc, "2.0");
    }

    assert.ok(
        !client.lines.join("\n").includes(app.config.ownerToken),
        "the token never reaches stdout",
    );
    assert.ok(!client.stderr.includes(app.config.ownerToken), "the token never reaches stderr");
}

/** Wait for a session's process prompt to finish and return its response. */
async function waitForUpdate(
    client: AcpClient,
    predicate: (update: Record<string, unknown>) => boolean,
    what: string,
    timeoutMs = 15_000,
): Promise<Record<string, unknown>> {
    let found: Record<string, unknown> | undefined;

    await until(
        () => {
            found = client.updates().find(predicate);

            return found !== undefined;
        },
        what,
        timeoutMs,
    );

    return found!;
}

function textOfUpdate(update: Record<string, unknown>): string {
    const content = update.content as { text?: unknown } | undefined;

    return typeof content?.text === "string" ? content.text : "";
}

let model: ReturnType<typeof modelWith>;

before(async () => {
    model = modelWith(200);
    app = await openApp(model);
    app.config.defaultModel = { provider: "faux", modelId: "faux-1", thinkingLevel: "off" };
    server = createServer(
        createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
    );
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

beforeEach(() => {
    handler = defaultHandler;
});

after(async () => {
    server.closeAllConnections();
    server.close();
    await app.close();
    cleanUp();
});

// ─── Protocol basics ────────────────────────────────────────────────────

test("initialize negotiates ACP v1 with honest capabilities, and bad messages follow JSON-RPC 2.0", async () => {
    const client = new AcpClient();

    try {
        const beforeInit = await client.error("session/list", {});

        assert.equal(beforeInit.code, -32600);

        const initialized = await client.initialize(1);

        assert.equal(initialized.protocolVersion, 1);
        assert.deepEqual(
            (initialized.agentCapabilities as Record<string, unknown>).promptCapabilities,
            {
                image: false,
                audio: false,
                embeddedContext: false,
            },
        );
        assert.deepEqual(
            (initialized.agentCapabilities as Record<string, unknown>).mcpCapabilities,
            {
                http: false,
                sse: false,
            },
        );
        assert.equal((initialized.agentCapabilities as Record<string, unknown>).loadSession, true);
        assert.deepEqual(
            (initialized.agentCapabilities as Record<string, unknown>).sessionCapabilities,
            {
                list: {},
                resume: {},
                close: {},
            },
        );
        assert.deepEqual(initialized.authMethods, []);
        assert.equal((initialized.agentInfo as Record<string, unknown>).name, "hadal");

        const other = await client.initialize(2);

        assert.equal(
            other.protocolVersion,
            1,
            "an unsupported version gets the latest the agent speaks",
        );

        const unknown = await client.error("agent/does-not-exist", {});

        assert.equal(unknown.code, -32601);
        assert.deepEqual(await client.error("session/set_mode", { sessionId: "x", modeId: "y" }), {
            code: -32601,
            message: "Method not found: session/set_mode",
        });
        assert.equal((await client.error("session/new", { cwd: "relative" })).code, -32602);
        assert.equal((await client.error("authenticate", { methodId: "none" })).code, -32602);

        client.writeRaw("not json\n");

        await until(
            () => client.messages.some((message) => message.error?.code === -32700),
            "a parse error response",
        );

        client.writeRaw("[{}]\n");

        await until(
            () => client.messages.some((message) => message.error?.code === -32600),
            "a batch invalid request response",
        );

        assertClean(client);
    } finally {
        await client.stop(false);
    }
});

test("session/new maps to a HADAL session in cwd, and prompts stream text with the right stop reason", async () => {
    const client = new AcpClient();

    try {
        await client.initialize();

        const folder = join(root, "acp-cwd");

        mkdirSync(folder, { recursive: true });

        const sessionId = await client.newSession(folder);

        assert.match(sessionId, /^hadal-[0-9]+$/);

        const convId = Number(sessionId.slice("hadal-".length));
        const row = (await (
            await fetch(`${url}/api/sessions/${convId}`, {
                headers: { Authorization: `Bearer ${app.config.ownerToken}` },
            })
        ).json()) as { cwd: string; client?: string; busy: boolean };

        assert.equal(row.cwd, folder);
        assert.equal(row.client, "terminal");

        const first = await client.prompt(sessionId, "hello acp");

        assert.equal(first.error, undefined);
        assert.deepEqual(first.result, { stopReason: "end_turn" });

        const chunks = client
            .updates(sessionId)
            .filter((update) => update.sessionUpdate === "agent_message_chunk")
            .map(textOfUpdate)
            .join("");

        assert.equal(chunks, "echo: hello acp");
        assert.equal(
            client
                .updates(sessionId)
                .some((update) => update.sessionUpdate === "user_message_chunk"),
            false,
        );

        // A second prompt continues the same durable HADAL conversation.
        const second = await client.prompt(sessionId, "again");

        assert.deepEqual(second.result, { stopReason: "end_turn" });

        const allText = client
            .updates(sessionId)
            .filter((update) => update.sessionUpdate === "agent_message_chunk")
            .map(textOfUpdate)
            .join("");

        assert.match(allText, /echo: hello acp/);
        assert.match(allText, /echo: again/);

        // Resource links are accepted as text references; unsupported blocks and MCP servers are refused.
        const linked = await client.result("session/prompt", {
            sessionId,
            prompt: [
                { type: "resource_link", name: "docs", uri: "file:///tmp/docs" },
                { type: "text", text: "explain" },
            ],
        });

        assert.deepEqual(linked, { stopReason: "end_turn" });
        assert.match(
            client
                .updates(sessionId)
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /\[resource: docs <file:\/\/\/tmp\/docs>\]/,
        );

        const imageError = await client.error("session/prompt", {
            sessionId,
            prompt: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
        });

        assert.equal(imageError.code, -32602);
        assert.match(imageError.message, /image/);

        const mcpError = await client.error("session/new", {
            cwd: folder,
            mcpServers: [{ name: "x", command: "/bin/true", args: [], env: [] }],
        });

        assert.equal(mcpError.code, -32602);
        assert.match(mcpError.message, /MCP/);
        assert.equal(
            (
                await client.error("session/new", {
                    cwd: folder,
                    mcpServers: [],
                    additionalDirectories: [folder],
                })
            ).code,
            -32602,
        );
        assert.equal(
            (
                await client.error("session/new", {
                    cwd: folder,
                    mcpServers: [],
                    systemPrompt: { mode: "append", content: [{ type: "text", text: "x" }] },
                })
            ).code,
            -32602,
        );
        assert.equal(
            (
                await client.error("session/prompt", {
                    sessionId: "hadal-999999",
                    prompt: [{ type: "text", text: "x" }],
                })
            ).code,
            -32002,
        );

        assertClean(client);
    } finally {
        await client.stop(false);
    }
});

test("thinking chunks, tool calls, results and failed runs map to ACP updates and errors", async () => {
    let failNext = true;

    handler = (request) => {
        const { role, text } = lastText(request as never);

        if (role === "user" && text === "think first") {
            return fauxAssistantMessage([fauxThinking("pondering"), fauxText("thought answer")]);
        }

        if (role === "user" && text === "run tool") {
            return fauxAssistantMessage(
                [fauxToolCall("bash", { command: "echo tool-ok" }, { id: "call_tool_1" })],
                { stopReason: "toolUse" },
            );
        }

        if (role === "toolResult") {
            return fauxAssistantMessage([fauxText("tool done")]);
        }

        if (role === "user" && text === "fail now") {
            if (failNext) {
                return fauxAssistantMessage([fauxText("")], {
                    stopReason: "error",
                    errorMessage: "model exploded",
                });
            }

            return fauxAssistantMessage([fauxText("recovered")]);
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const sessionId = await client.newSession();

        const thought = await client.prompt(sessionId, "think first");

        assert.deepEqual(thought.result, { stopReason: "end_turn" });

        const updates = client.updates(sessionId);

        assert.ok(
            updates.some((update) => update.sessionUpdate === "agent_thought_chunk"),
            "thinking streams as agent_thought_chunk",
        );
        assert.match(
            updates
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /thought answer/,
        );

        const tool = await client.prompt(sessionId, "run tool");

        assert.deepEqual(tool.result, { stopReason: "end_turn" });

        const toolUpdates = client.updates(sessionId);
        const created = toolUpdates.find(
            (update) => update.sessionUpdate === "tool_call" && update.toolCallId === "call_tool_1",
        );

        assert.ok(created, "a tool_call notification names the call");
        assert.equal(created.title, "bash: echo tool-ok");
        assert.equal(created.kind, "execute");
        assert.equal(created.name, "bash");
        assert.equal(created.status, "pending");

        const final = toolUpdates.find(
            (update) =>
                update.sessionUpdate === "tool_call_update" &&
                update.toolCallId === "call_tool_1" &&
                update.status === "completed",
        );

        assert.ok(final, "the tool result completes the call");
        assert.match(JSON.stringify(final.content), /tool-ok/);
        assert.match(
            toolUpdates
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /tool done/,
        );

        const failed = await client.error("session/prompt", {
            sessionId,
            prompt: [{ type: "text", text: "fail now" }],
        });

        assert.equal(failed.code, -32603);
        assert.match(failed.message, /model exploded/);

        failNext = false;

        const recovered = await client.prompt(sessionId, "fail now");

        assert.deepEqual(recovered.result, { stopReason: "end_turn" });
        assert.match(
            client
                .updates(sessionId)
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /recovered/,
        );

        assertClean(client);
    } finally {
        await client.stop(false);
    }
});

// ─── Approvals ──────────────────────────────────────────────────────────

function deferred() {
    let resolve: () => void = () => {};

    const promise = new Promise<void>((done) => {
        resolve = done;
    });

    return { promise, resolve };
}

test("session/request_permission answers HADAL approvals for allow and deny", async () => {
    const gate = deferred();

    handler = (request) => {
        const { text } = lastText(request as never);

        if (text === "needs approval") {
            return gate.promise.then(() => fauxAssistantMessage([fauxText("approved work")]));
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const sessionId = await client.newSession();
        const convId = Number(sessionId.slice("hadal-".length));

        const prompt = client.prompt(sessionId, "needs approval");

        await until(() => app.isBusy(convId as never), "the HADAL run to start");

        const first = app.approvals.request(
            {
                id: "approval-allow",
                conversationId: convId as never,
                taskId: 1 as never,
                callId: "call_perm_1",
                tool: "bash",
                subject: "rm -rf build",
                reason: "risk",
                createdAt: Date.now(),
            },
            context,
        );

        let permission: PermissionRequest | undefined;

        await until(() => {
            permission = client.serverRequests.find(
                (request) => request.params.toolCall.toolCallId === "call_perm_1",
            );

            return permission !== undefined;
        }, "the permission request for allow");

        assert.equal(permission!.params.sessionId, sessionId);
        assert.equal(permission!.params.toolCall.kind, "execute");
        assert.equal(permission!.params.toolCall.title, "bash: rm -rf build");
        assert.deepEqual(
            permission!.params.options.map((option) => option.kind),
            ["allow_once", "reject_once"],
        );

        client.respondPermission(permission!.id, "allow");

        assert.deepEqual(await first, { allow: true, by: app.config.users[0]!.name });

        const second = app.approvals.request(
            {
                id: "approval-deny",
                conversationId: convId as never,
                taskId: 1 as never,
                callId: "call_perm_2",
                tool: "write",
                subject: "write notes.txt",
                reason: "risk",
                createdAt: Date.now(),
            },
            context,
        );

        let deniedPermission: PermissionRequest | undefined;

        await until(() => {
            deniedPermission = client.serverRequests.find(
                (request) => request.params.toolCall.toolCallId === "call_perm_2",
            );

            return deniedPermission !== undefined;
        }, "the permission request for deny");

        assert.equal(deniedPermission!.params.toolCall.kind, "edit");
        assert.equal(deniedPermission!.params.toolCall.title, "write: write notes.txt");
        client.respondPermission(deniedPermission!.id, "deny");

        assert.deepEqual(await second, { allow: false, by: app.config.users[0]!.name });

        gate.resolve();

        const result = await prompt;

        assert.deepEqual(result.result, { stopReason: "end_turn" });

        const toolCall = client
            .updates(sessionId)
            .find(
                (update) =>
                    update.sessionUpdate === "tool_call" && update.toolCallId === "call_perm_1",
            );

        assert.ok(toolCall, "an approval for a call without a tool entry creates its tool_call");

        assertClean(client);
    } finally {
        gate.resolve();
        await client.stop(false);
    }
});

// ─── Cancellation, concurrency and disconnects ──────────────────────────

test("session/cancel stops the HADAL run and resolves the prompt with cancelled", async () => {
    handler = (request) => {
        const { text } = lastText(request as never);

        if (text === "stream long") {
            return fauxAssistantMessage([
                fauxText(Array.from({ length: 400 }, (_, index) => `word${index} `).join("")),
            ]);
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const sessionId = await client.newSession();
        const convId = Number(sessionId.slice("hadal-".length));
        const prompt = client.prompt(sessionId, "stream long", 25_000);

        await waitForUpdate(
            client,
            (update) => update.sessionUpdate === "agent_message_chunk",
            "the answer to start streaming",
        );
        assert.equal(app.isBusy(convId as never), true);

        client.notify("session/cancel", { sessionId });

        const result = await prompt;

        assert.deepEqual(result.result, { stopReason: "cancelled" });

        await until(() => !app.isBusy(convId as never), "the HADAL run to stop");

        const next = await client.prompt(sessionId, "after cancel");

        assert.deepEqual(next.result, { stopReason: "end_turn" });
        assert.match(
            client
                .updates(sessionId)
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /echo: after cancel/,
        );

        assertClean(client);
    } finally {
        await client.stop(false);
    }
});

test("cancelling immediately after a prompt still resolves cancelled and stops the run", async () => {
    handler = (request) => {
        const { text } = lastText(request as never);

        if (text === "cancel at once") {
            return fauxAssistantMessage([
                fauxText(Array.from({ length: 400 }, (_, index) => `word${index} `).join("")),
            ]);
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const sessionId = await client.newSession();
        const convId = Number(sessionId.slice("hadal-".length));
        const prompt = client.prompt(sessionId, "cancel at once", 15_000);

        client.notify("session/cancel", { sessionId });

        const result = await prompt;

        assert.deepEqual(result.result, { stopReason: "cancelled" });
        await until(() => !app.isBusy(convId as never), "the immediately cancelled run to stop");
        assertClean(client);
    } finally {
        await client.stop(false);
    }
});

test("concurrent sessions run independently and a second prompt in one session fails cleanly", async () => {
    const gates = {
        one: deferred(),
        two: deferred(),
    };

    handler = (request) => {
        const { text } = lastText(request as never);

        if (text === "gate-one") {
            return gates.one.promise.then(() => fauxAssistantMessage([fauxText("answer one")]));
        }

        if (text === "gate-two") {
            return gates.two.promise.then(() => fauxAssistantMessage([fauxText("answer two")]));
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const folderOne = join(root, "acp-one");
        const folderTwo = join(root, "acp-two");

        mkdirSync(folderOne, { recursive: true });
        mkdirSync(folderTwo, { recursive: true });

        const sessionOne = await client.newSession(folderOne);
        const sessionTwo = await client.newSession(folderTwo);
        const convOne = Number(sessionOne.slice("hadal-".length));
        const convTwo = Number(sessionTwo.slice("hadal-".length));

        const promptOne = client.prompt(sessionOne, "gate-one", 25_000);
        const promptTwo = client.prompt(sessionTwo, "gate-two", 25_000);

        await until(
            () => app.isBusy(convOne as never) && app.isBusy(convTwo as never),
            "both HADAL runs to be busy",
        );

        const conflict = await client.error("session/prompt", {
            sessionId: sessionOne,
            prompt: [{ type: "text", text: "too soon" }],
        });

        assert.equal(conflict.code, -32603);
        assert.match(conflict.message, /already running/);

        gates.one.resolve();

        assert.deepEqual((await promptOne).result, { stopReason: "end_turn" });
        assert.equal(app.isBusy(convTwo as never), true, "session two keeps running");

        gates.two.resolve();

        assert.deepEqual((await promptTwo).result, { stopReason: "end_turn" });

        const oneText = client
            .updates(sessionOne)
            .filter((update) => update.sessionUpdate === "agent_message_chunk")
            .map(textOfUpdate)
            .join("");

        const twoText = client
            .updates(sessionTwo)
            .filter((update) => update.sessionUpdate === "agent_message_chunk")
            .map(textOfUpdate)
            .join("");

        assert.match(oneText, /answer one/);
        assert.doesNotMatch(oneText, /answer two/);
        assert.match(twoText, /answer two/);
        assert.doesNotMatch(twoText, /answer one/);

        assertClean(client);
    } finally {
        gates.one.resolve();
        gates.two.resolve();
        await client.stop(false);
    }
});

test("closing stdin aborts an active run and leaves the HADAL session durable", async () => {
    handler = (request) => {
        const { text } = lastText(request as never);

        if (text === "disconnect while busy") {
            return fauxAssistantMessage([
                fauxText(Array.from({ length: 400 }, (_, index) => `word${index} `).join("")),
            ]);
        }

        return echoReply(request as never);
    };

    const client = new AcpClient();

    try {
        await client.initialize();
        const sessionId = await client.newSession();
        const convId = Number(sessionId.slice("hadal-".length));

        void client.prompt(sessionId, "disconnect while busy", 25_000).catch(() => {});

        await waitForUpdate(
            client,
            (update) => update.sessionUpdate === "agent_message_chunk",
            "the answer before disconnect",
        );
        assert.equal(app.isBusy(convId as never), true);

        const code = await client.stop();

        assert.equal(code, 0);
        await until(() => !app.isBusy(convId as never), "the aborted run to stop");

        const response = await fetch(`${url}/api/sessions/${convId}`, {
            headers: { Authorization: `Bearer ${app.config.ownerToken}` },
        });

        assert.equal(response.status, 200);
        assert.equal(((await response.json()) as { id: number }).id, convId);
        assertClean(client);
    } finally {
        if (client.child.exitCode === null) {
            client.child.kill("SIGKILL");
            await client.stop(false);
        }
    }
});

// ─── List, load, resume, close ──────────────────────────────────────────

test("session/list, session/load and session/resume use stable HADAL ids across processes", async () => {
    const client = new AcpClient();
    let sessionId: string;
    let convId: number;
    const folder = join(root, "acp-reload");
    const other = join(root, "acp-other");

    mkdirSync(folder, { recursive: true });
    mkdirSync(other, { recursive: true });

    try {
        await client.initialize();
        sessionId = await client.newSession(folder);
        convId = Number(sessionId.slice("hadal-".length));

        const prompt = await client.prompt(sessionId, "remember this");

        assert.deepEqual(prompt.result, { stopReason: "end_turn" });
        assertClean(client);
    } finally {
        await client.stop(false);
    }

    const second = new AcpClient();

    try {
        await second.initialize();

        const listed = await second.result<{
            sessions: { sessionId: string; cwd: string; title?: string; updatedAt?: string }[];
        }>("session/list", { cwd: folder });

        assert.ok(listed.sessions.some((row) => row.sessionId === sessionId));
        assert.ok(listed.sessions.every((row) => row.cwd === folder));

        const elsewhere = await second.result<{ sessions: { sessionId: string }[] }>(
            "session/list",
            { cwd: other },
        );

        assert.equal(
            elsewhere.sessions.some((row) => row.sessionId === sessionId),
            false,
        );
        assert.equal((await second.error("session/list", { cursor: "bad" })).code, -32602);

        const loaded = await second.result("session/load", {
            sessionId,
            cwd: folder,
            mcpServers: [],
        });

        assert.deepEqual(loaded, {});

        const replay = second.updates(sessionId);

        assert.ok(
            replay.some(
                (update) =>
                    update.sessionUpdate === "user_message_chunk" &&
                    textOfUpdate(update) === "remember this",
            ),
        );
        assert.match(
            replay
                .filter((update) => update.sessionUpdate === "agent_message_chunk")
                .map(textOfUpdate)
                .join(""),
            /echo: remember this/,
        );

        const afterLoad = await second.prompt(sessionId, "continued");

        assert.deepEqual(afterLoad.result, { stopReason: "end_turn" });

        const closed = await second.result("session/close", { sessionId });

        assert.deepEqual(closed, {});
        assert.deepEqual(await second.result("session/close", { sessionId }), {});

        const countBefore = second.notifications.length;
        const resumed = await second.result("session/resume", {
            sessionId,
            cwd: folder,
            mcpServers: [],
        });

        assert.deepEqual(resumed, {});
        assert.equal(
            second.notifications.length,
            countBefore,
            "resume does not replay conversation history",
        );

        const afterResume = await second.prompt(sessionId, "resumed");

        assert.deepEqual(afterResume.result, { stopReason: "end_turn" });

        const missing = await second.error("session/load", {
            sessionId: "hadal-999999",
            cwd: folder,
            mcpServers: [],
        });

        assert.equal(missing.code, -32002);
        assert.deepEqual(missing.data, { sessionId: "hadal-999999" });

        const wrongCwd = await second.error("session/load", {
            sessionId,
            cwd: other,
            mcpServers: [],
        });

        assert.equal(wrongCwd.code, -32602);
        assert.equal(convId > 0, true);

        assertClean(second);
    } finally {
        await second.stop(false);
    }
});
