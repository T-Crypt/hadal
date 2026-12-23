/**
 * The ACP agent: maps ACP sessions, prompts, streaming updates and permission requests onto ordinary HADAL sessions
 * through the server's HTTP API and event stream. One prompt turn runs at a time per ACP session; separate sessions
 * run in parallel. Cancellation stops the HADAL run, approvals answer HADAL's own approvals, and closing stdin aborts
 * active turns without touching other sessions or runs.
 */
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { pocketVersion } from "../server/versions.ts";
import {
    HadalClient,
    type HadalApproval,
    type HadalBlock,
    type HadalEntry,
    type HadalLive,
    type HadalSessionList,
    type HadalSessionRow,
    type HadalStream,
    type HadalView,
} from "./hadal.ts";
import { type JsonRpcId, RpcError } from "./jsonrpc.ts";
import {
    ACP_METHODS,
    ACP_PROTOCOL_VERSION,
    PERMISSION_OPTIONS,
    type StopReason,
    type ToolKind,
    type ToolStatus,
    absoluteCwd,
    liveToolInProgress,
    oneLine,
    paramsObject,
    promptToText,
    rejectUnsupportedSessionOptions,
    requiredString,
    toolKind,
    toolLocations,
    toolTitle,
} from "./protocol.ts";

export interface AcpPeer {
    notify(method: string, params?: unknown): void;
    request(method: string, params?: unknown): Promise<unknown>;
}

interface ToolState {
    callId: string;
    name: string;
    title: string;
    kind: ToolKind;
    status: ToolStatus;
    output: string;
    resultDone: boolean;
}

interface StreamState {
    messageId: string;
    text: string;
    thinking: string;
    attempt: number;
}

interface Turn {
    key: JsonRpcId;
    baselineEntryId: number;
    baselineFailed: boolean;
    baselineFailure: string | undefined;
    sawRowFailureCleared: boolean;
    rowFailure: string | undefined;
    userEntryId: number | undefined;
    lastAssistantEntry: HadalEntry | undefined;
    cancelRequested: boolean;
    observedBusy: boolean;
    abortedWhileBusy: boolean;
    submitted: boolean;
    finished: boolean;
    resolve(value: { stopReason: StopReason }): void;
    reject(error: RpcError): void;
    promise: Promise<{ stopReason: StopReason }>;
}

interface Session {
    acpId: string;
    convId: number;
    cwd: string;
    stream: HadalStream;
    closed: boolean;
    receivedInitial: boolean;
    initialPending: boolean;
    initialView: HadalView | undefined;
    queuedViews: HadalView[];
    readyPromise: Promise<HadalView>;
    resolveReady(view: HadalView): void;
    rejectReady(error: Error): void;
    history: Map<number, HadalEntry>;
    lastEntryId: number;
    busy: boolean;
    row: HadalSessionRow | undefined;
    streamState: StreamState | undefined;
    messageSerial: number;
    toolCalls: Map<string, ToolState>;
    seenApprovals: Set<string>;
    activeTurn: Turn | undefined;
}

function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function sortedEntries(entries: HadalEntry[] | undefined): HadalEntry[] {
    return (entries ?? [])
        .filter((entry) => typeof entry.id === "number" && Number.isFinite(entry.id))
        .sort((a, b) => a.id - b.id);
}

function blockText(blocks: HadalBlock[], type: "text" | "thinking"): string {
    return blocks
        .filter(
            (block) =>
                block.type === type &&
                typeof block.text === "string" &&
                !(type === "thinking" && block.redacted === true),
        )
        .map((block) => block.text ?? "")
        .join("");
}

function conversationOf(sessionId: string): number | undefined {
    const match = /^hadal-([0-9]+)$/.exec(sessionId);

    if (match === null) {
        return undefined;
    }

    const id = Number(match[1]);

    return Number.isSafeInteger(id) ? id : undefined;
}

function sameDirectory(left: string, right: string): boolean {
    if (resolve(left) === resolve(right)) {
        return true;
    }

    try {
        return realpathSync.native(resolve(left)) === realpathSync.native(resolve(right));
    } catch {
        return false;
    }
}

function isNotFound(error: unknown): boolean {
    return / answered 404\b/.test(messageOf(error));
}

function mapStopReason(stopReason: string | undefined): StopReason {
    switch (stopReason) {
        case "length":
            return "max_tokens";
        case "aborted":
            return "cancelled";
        case "toolUse":
            return "max_turn_requests";
        default:
            return "end_turn";
    }
}

export class AcpAgent {
    readonly #client: HadalClient;
    readonly #peer: AcpPeer;
    readonly #log: (line: string) => void;
    readonly #sessions = new Map<string, Session>();
    #initialized = false;
    #closing = false;

    constructor(options: { client: HadalClient; peer: AcpPeer; log: (line: string) => void }) {
        this.#client = options.client;
        this.#peer = options.peer;
        this.#log = options.log;
    }

    // ─── JSON-RPC requests and notifications ───────────────────────────────

    async request(method: string, params: unknown, id: JsonRpcId): Promise<unknown> {
        if (this.#closing) {
            throw new RpcError(-32603, "HADAL ACP is shutting down");
        }

        if (!this.#initialized && method !== ACP_METHODS.initialize) {
            throw new RpcError(-32600, `Connection is not initialized (received ${method})`);
        }

        switch (method) {
            case ACP_METHODS.initialize:
                return this.#initialize(params);
            case ACP_METHODS.authenticate:
                return this.#authenticate(params);
            case ACP_METHODS.sessionNew:
                return this.#newSession(params);
            case ACP_METHODS.sessionLoad:
                return this.#loadSession(params, true);
            case ACP_METHODS.sessionResume:
                return this.#loadSession(params, false);
            case ACP_METHODS.sessionList:
                return this.#listSessions(params);
            case ACP_METHODS.sessionPrompt:
                return this.#prompt(params, id);
            case ACP_METHODS.sessionClose:
                return this.#closeSession(params);
            default:
                throw new RpcError(-32601, `Method not found: ${method}`);
        }
    }

    notification(method: string, params: unknown): void {
        if (this.#closing) {
            return;
        }

        if (method === ACP_METHODS.sessionCancel) {
            this.#cancel(params);

            return;
        }

        if (method === ACP_METHODS.cancelRequest) {
            this.#cancelRequest(params);

            return;
        }

        this.#log(`ignored notification ${method}`);
    }

    // ─── Lifecycle methods ─────────────────────────────────────────────────

    #initialize(params: unknown): Record<string, unknown> {
        const input = paramsObject(params, "initialize");
        const version = input.protocolVersion;

        if (
            typeof version !== "number" ||
            !Number.isInteger(version) ||
            version < 0 ||
            version > 65535
        ) {
            throw new RpcError(-32602, "initialize: protocolVersion must be a 16-bit integer");
        }

        if (
            input.clientCapabilities !== undefined &&
            input.clientCapabilities !== null &&
            (typeof input.clientCapabilities !== "object" ||
                Array.isArray(input.clientCapabilities))
        ) {
            throw new RpcError(-32602, "initialize: clientCapabilities must be an object");
        }

        if (
            input.clientInfo !== undefined &&
            input.clientInfo !== null &&
            (typeof input.clientInfo !== "object" || Array.isArray(input.clientInfo))
        ) {
            throw new RpcError(-32602, "initialize: clientInfo must be an object");
        }

        this.#initialized = true;

        return {
            protocolVersion: ACP_PROTOCOL_VERSION,
            agentCapabilities: {
                loadSession: true,
                promptCapabilities: {
                    image: false,
                    audio: false,
                    embeddedContext: false,
                },
                mcpCapabilities: { http: false, sse: false },
                sessionCapabilities: { list: {}, resume: {}, close: {} },
            },
            authMethods: [],
            agentInfo: { name: "hadal", title: "HADAL", version: pocketVersion() },
        };
    }

    #authenticate(params: unknown): never {
        const input = paramsObject(params, "authenticate");

        if (typeof input.methodId !== "string" || input.methodId === "") {
            throw new RpcError(-32602, "authenticate: methodId must be a non-empty string");
        }

        throw new RpcError(
            -32602,
            "authenticate: HADAL ACP has no authentication methods; it runs as the local server owner",
        );
    }

    async #newSession(params: unknown): Promise<{ sessionId: string }> {
        const method = "session/new";
        const input = paramsObject(params, method);
        const cwd = absoluteCwd(input, method);

        rejectUnsupportedSessionOptions(input, method);

        let row: HadalSessionRow;

        try {
            const id = await this.#client.createSession(cwd);

            await this.#client.ensureModel(id);
            row = await this.#client.session(id);
        } catch (error) {
            throw new RpcError(
                -32603,
                `${method}: HADAL could not create the session: ${oneLine(messageOf(error), 400)}`,
            );
        }

        if (!isAbsolute(row.cwd)) {
            throw new RpcError(-32603, `${method}: HADAL created a session outside a local folder`);
        }

        try {
            const session = await this.#openSession(row, false);

            return { sessionId: session.acpId };
        } catch (error) {
            if (error instanceof RpcError) {
                throw error;
            }

            throw new RpcError(
                -32603,
                `${method}: could not open the HADAL session stream: ${oneLine(messageOf(error), 400)}`,
            );
        }
    }

    async #loadSession(params: unknown, replay: boolean): Promise<Record<string, never>> {
        const method = replay ? "session/load" : "session/resume";
        const input = paramsObject(params, method);
        const sessionId = requiredString(input, "sessionId", method);
        const cwd = absoluteCwd(input, method);

        rejectUnsupportedSessionOptions(input, method);

        const existing = this.#sessions.get(sessionId);

        if (existing !== undefined && !existing.closed) {
            if (!sameDirectory(cwd, existing.cwd)) {
                throw new RpcError(-32602, `${method}: cwd does not match the session's folder`);
            }

            return {};
        }

        const convId = conversationOf(sessionId);

        if (convId === undefined) {
            throw new RpcError(-32002, `Unknown session: ${sessionId}`, { sessionId });
        }

        let row: HadalSessionRow;

        try {
            row = await this.#client.session(convId);
        } catch (error) {
            if (isNotFound(error)) {
                throw new RpcError(-32002, `Unknown session: ${sessionId}`, { sessionId });
            }

            throw new RpcError(-32603, `${method}: ${oneLine(messageOf(error), 400)}`);
        }

        if (!sameDirectory(cwd, row.cwd)) {
            throw new RpcError(-32602, `${method}: cwd does not match the session's folder`);
        }

        try {
            await this.#openSession(row, replay);

            return {};
        } catch (error) {
            if (error instanceof RpcError) {
                throw error;
            }

            throw new RpcError(
                -32603,
                `${method}: could not open the HADAL session stream: ${oneLine(messageOf(error), 400)}`,
            );
        }
    }

    async #listSessions(params: unknown): Promise<Record<string, unknown>> {
        const method = "session/list";
        const input = params === undefined ? {} : paramsObject(params, method);
        let filter: string | undefined;

        if (input.cwd !== undefined && input.cwd !== null) {
            if (typeof input.cwd !== "string" || input.cwd === "" || !isAbsolute(input.cwd)) {
                throw new RpcError(-32602, `${method}: cwd must be an absolute path`);
            }

            filter = resolve(input.cwd);
        }

        if (input.cursor !== undefined && input.cursor !== null) {
            throw new RpcError(-32602, `${method}: invalid cursor`);
        }

        let rows: HadalSessionRow[];

        try {
            rows = await this.#client.listSessions();
        } catch (error) {
            throw new RpcError(-32603, `${method}: ${oneLine(messageOf(error), 400)}`);
        }

        const sessions = rows
            .filter(
                (row) =>
                    typeof row.cwd === "string" &&
                    (filter === undefined || sameDirectory(filter, row.cwd)),
            )
            .sort((a, b) => (b.updatedAt ?? b.id) - (a.updatedAt ?? a.id))
            .map((row) => ({
                sessionId: `hadal-${row.id}`,
                cwd: row.cwd,
                ...(typeof row.title === "string" ? { title: row.title } : {}),
                ...(typeof row.updatedAt === "number"
                    ? { updatedAt: new Date(row.updatedAt).toISOString() }
                    : {}),
            }));

        return { sessions };
    }

    async #closeSession(params: unknown): Promise<Record<string, never>> {
        const method = "session/close";
        const input = paramsObject(params, method);
        const sessionId = requiredString(input, "sessionId", method);
        const session = this.#sessions.get(sessionId);

        if (session === undefined || session.closed) {
            return {};
        }

        const turn = session.activeTurn;

        if (turn !== undefined && !turn.finished) {
            turn.cancelRequested = true;
            await this.#client.abort(session.convId).catch((error: unknown) => {
                this.#log(
                    `close abort for ${session.acpId} failed: ${oneLine(messageOf(error), 200)}`,
                );
            });
            this.#finishTurn(session, turn, { kind: "stop", stopReason: "cancelled" });
        }

        session.closed = true;
        this.#sessions.delete(sessionId);
        session.stream.stop();

        return {};
    }

    // ─── Sessions and their HADAL streams ─────────────────────────────────

    async #openSession(row: HadalSessionRow, replay: boolean): Promise<Session> {
        const acpId = `hadal-${row.id}`;

        let resolveReady: (view: HadalView) => void = () => {};

        let rejectReady: (error: Error) => void = () => {};

        const readyPromise = new Promise<HadalView>((resolve, reject) => {
            resolveReady = resolve;
            rejectReady = reject;
        });
        const session: Session = {
            acpId,
            convId: row.id,
            cwd: row.cwd,
            stream: { stop: () => {} },
            closed: false,
            receivedInitial: false,
            initialPending: false,
            initialView: undefined,
            queuedViews: [],
            readyPromise,
            resolveReady,
            rejectReady,
            history: new Map(),
            lastEntryId: 0,
            busy: false,
            row,
            streamState: undefined,
            messageSerial: 0,
            toolCalls: new Map(),
            seenApprovals: new Set(),
            activeTurn: undefined,
        };

        this.#sessions.set(acpId, session);
        session.stream = this.#client.stream(row.id, {
            onView: (view) => this.#onView(session, view),
            onSessions: (list) => this.#onSessions(session, list),
            onLost: (retryInMs) => {
                if (!session.closed) {
                    this.#log(
                        `HADAL event stream for ${acpId} dropped; reconnecting in ${Math.round(retryInMs / 1000)}s`,
                    );
                }
            },
            onError: (error) => this.#onStreamError(session, error),
        });

        try {
            const initial = await this.#waitReady(session);

            await this.#finishInitial(session, initial, replay);

            return session;
        } catch (error) {
            session.closed = true;
            this.#sessions.delete(acpId);
            session.stream.stop();

            throw error;
        }
    }

    async #waitReady(session: Session): Promise<HadalView> {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error("timed out waiting for the HADAL session view"));
            }, 30_000);
            timer.unref();
        });

        try {
            return await Promise.race([session.readyPromise, timeout]);
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }

    async #finishInitial(session: Session, view: HadalView, replay: boolean): Promise<void> {
        if (replay) {
            for (const entry of sortedEntries(view.entries)) {
                this.#replayEntry(session, entry);
            }
        }

        if (view.live !== undefined) {
            session.busy = view.live.busy === true;
            this.#live(session, view.live);
        }

        for (const approval of view.approvals ?? []) {
            this.#seeApproval(session, approval);
        }

        session.initialPending = false;

        for (const queued of session.queuedViews.splice(0)) {
            this.#processView(session, queued);
        }
    }

    #onView(session: Session, view: HadalView): void {
        if (session.closed) {
            return;
        }

        if (!session.receivedInitial) {
            session.receivedInitial = true;
            session.initialView = view;
            session.initialPending = true;

            for (const entry of sortedEntries(view.entries)) {
                session.history.set(entry.id, entry);
                session.lastEntryId = Math.max(session.lastEntryId, entry.id);
            }

            session.busy = view.live?.busy === true;
            session.resolveReady(view);

            return;
        }

        if (session.initialPending) {
            session.queuedViews.push(view);

            return;
        }

        this.#processView(session, view);
    }

    #processView(session: Session, view: HadalView): void {
        if (session.closed) {
            return;
        }

        for (const entry of sortedEntries(view.entries)) {
            if (entry.id <= session.lastEntryId) {
                continue;
            }

            session.history.set(entry.id, entry);
            session.lastEntryId = entry.id;
            this.#entry(session, entry);
        }

        if (view.live !== undefined) {
            session.busy = view.live.busy === true;
            this.#live(session, view.live);
        }

        for (const approval of view.approvals ?? []) {
            this.#seeApproval(session, approval);
        }

        this.#checkTurn(session);
    }

    #onSessions(session: Session, list: HadalSessionList): void {
        if (session.closed || !Array.isArray(list?.sessions)) {
            return;
        }

        const row = list.sessions.find((each) => each.id === session.convId);

        if (row === undefined) {
            return;
        }

        session.row = row;

        const turn = session.activeTurn;

        if (turn !== undefined && !turn.finished) {
            if (row.failed !== true) {
                turn.sawRowFailureCleared = true;
            } else {
                const failure =
                    typeof row.failure === "string" && row.failure !== ""
                        ? row.failure
                        : "HADAL run failed";

                if (turn.sawRowFailureCleared || failure !== turn.baselineFailure) {
                    turn.rowFailure = failure;
                }
            }
        }

        this.#checkTurn(session);
    }

    #onStreamError(session: Session, error: Error): void {
        if (session.closed) {
            return;
        }

        if (!session.receivedInitial) {
            session.rejectReady(error);
        }

        const turn = session.activeTurn;

        if (turn !== undefined && !turn.finished) {
            this.#finishTurn(session, turn, {
                kind: "error",
                message: `HADAL event stream failed: ${messageOf(error)}`,
            });
        }
    }

    // ─── Prompt turns ─────────────────────────────────────────────────────

    async #prompt(params: unknown, id: JsonRpcId): Promise<{ stopReason: StopReason }> {
        const method = "session/prompt";
        const input = paramsObject(params, method);
        const sessionId = requiredString(input, "sessionId", method);
        const session = this.#requireSession(sessionId);
        const text = promptToText(input.prompt);

        if (session.activeTurn !== undefined && !session.activeTurn.finished) {
            throw new RpcError(
                -32603,
                `${method}: a prompt turn is already running in this session`,
            );
        }

        const turn = this.#turn(id, session);

        session.activeTurn = turn;

        try {
            await this.#client.submit(session.convId, text);
            turn.submitted = true;
            this.#checkTurn(session);

            return await turn.promise;
        } catch (error) {
            if (!turn.finished) {
                turn.finished = true;

                if (session.activeTurn === turn) {
                    session.activeTurn = undefined;
                }
            }

            if (error instanceof RpcError) {
                throw error;
            }

            throw new RpcError(
                -32603,
                `${method}: HADAL did not take the message: ${oneLine(messageOf(error), 400)}`,
            );
        }
    }

    #turn(key: JsonRpcId, session: Session): Turn {
        let resolve: (value: { stopReason: StopReason }) => void = () => {};

        let reject: (error: RpcError) => void = () => {};

        const promise = new Promise<{ stopReason: StopReason }>((ok, fail) => {
            resolve = ok;
            reject = fail;
        });

        // A turn can be rejected while its request is still waiting on submit; awaiting it then still rejects.
        void promise.catch(() => {});

        const baselineFailed = session.row?.failed === true;

        return {
            key,
            baselineEntryId: session.lastEntryId,
            baselineFailed,
            baselineFailure: session.row?.failure,
            sawRowFailureCleared: !baselineFailed,
            rowFailure: undefined,
            userEntryId: undefined,
            lastAssistantEntry: undefined,
            cancelRequested: false,
            observedBusy: false,
            abortedWhileBusy: false,
            submitted: false,
            finished: false,
            resolve,
            reject,
            promise,
        };
    }

    #requireSession(sessionId: string): Session {
        const session = this.#sessions.get(sessionId);

        if (session === undefined || session.closed) {
            throw new RpcError(-32002, `Unknown session: ${sessionId}`, { sessionId });
        }

        return session;
    }

    #checkTurn(session: Session): void {
        const turn = session.activeTurn;

        if (turn === undefined || turn.finished || !turn.submitted) {
            return;
        }

        if (session.busy) {
            turn.observedBusy = true;

            if (turn.cancelRequested && !turn.abortedWhileBusy) {
                turn.abortedWhileBusy = true;
                this.#abort(session);
            }
        }

        if (turn.cancelRequested) {
            if (
                !session.busy &&
                (turn.observedBusy ||
                    turn.lastAssistantEntry !== undefined ||
                    turn.rowFailure !== undefined)
            ) {
                this.#finishTurn(session, turn, { kind: "stop", stopReason: "cancelled" });
            }

            return;
        }

        if (session.busy) {
            return;
        }

        const last = turn.lastAssistantEntry;

        if (last !== undefined && typeof last.error === "string" && last.error !== "") {
            this.#finishTurn(session, turn, { kind: "error", message: last.error });

            return;
        }

        if (turn.rowFailure !== undefined) {
            this.#finishTurn(session, turn, { kind: "error", message: turn.rowFailure });

            return;
        }

        if (last !== undefined) {
            if (last.stopReason === "error") {
                this.#finishTurn(session, turn, {
                    kind: "error",
                    message: "HADAL run failed",
                });

                return;
            }

            this.#finishTurn(session, turn, {
                kind: "stop",
                stopReason: mapStopReason(last.stopReason),
            });
        }
    }

    #finishTurn(
        session: Session,
        turn: Turn,
        result: { kind: "stop"; stopReason: StopReason } | { kind: "error"; message: string },
    ): void {
        if (turn.finished) {
            return;
        }

        turn.finished = true;

        if (session.activeTurn === turn) {
            session.activeTurn = undefined;
        }

        session.streamState = undefined;

        if (result.kind === "stop") {
            turn.resolve({ stopReason: result.stopReason });
        } else {
            turn.reject(
                new RpcError(
                    -32603,
                    `HADAL run failed: ${oneLine(result.message === "" ? "unknown error" : result.message, 500)}`,
                ),
            );
        }
    }

    #abort(session: Session): void {
        void this.#client.abort(session.convId).catch((error: unknown) => {
            if (!this.#closing) {
                this.#log(`abort for ${session.acpId} failed: ${oneLine(messageOf(error), 200)}`);
            }
        });
    }

    #cancel(params: unknown): void {
        if (typeof params !== "object" || params === null || Array.isArray(params)) {
            return;
        }

        const sessionId = (params as Record<string, unknown>).sessionId;

        if (typeof sessionId !== "string") {
            return;
        }

        const session = this.#sessions.get(sessionId);

        if (session !== undefined && !session.closed) {
            this.#cancelSession(session);
        }
    }

    #cancelRequest(params: unknown): void {
        if (typeof params !== "object" || params === null || Array.isArray(params)) {
            return;
        }

        const requestId = (params as Record<string, unknown>).requestId;

        if (typeof requestId !== "string" && typeof requestId !== "number" && requestId !== null) {
            return;
        }

        for (const session of this.#sessions.values()) {
            const turn = session.activeTurn;

            if (turn !== undefined && !turn.finished && turn.key === requestId) {
                this.#cancelSession(session);

                return;
            }
        }
    }

    #cancelSession(session: Session): void {
        const turn = session.activeTurn;

        if (turn === undefined || turn.finished) {
            return;
        }

        turn.cancelRequested = true;

        // Abort once the run is known to be running: aborting before HADAL's run task starts can leave the queued
        // input never placed and no view to finish the turn. If it has not started yet, #checkTurn aborts on the first
        // busy view; a fast run that finishes first still ends as cancelled through its new entries.
        if (session.busy) {
            turn.abortedWhileBusy = true;
            this.#abort(session);
        }

        this.#checkTurn(session);
    }

    // ─── Entries and live views as ACP updates ────────────────────────────

    #entry(session: Session, entry: HadalEntry): void {
        const turn = session.activeTurn;

        if (entry.kind === "user") {
            if (
                turn !== undefined &&
                !turn.finished &&
                entry.id > turn.baselineEntryId &&
                turn.userEntryId === undefined
            ) {
                turn.userEntryId = entry.id;
            }

            return;
        }

        if (entry.kind === "assistant") {
            this.#assistantEntry(session, entry);

            if (
                turn !== undefined &&
                !turn.finished &&
                turn.userEntryId !== undefined &&
                entry.id > turn.userEntryId
            ) {
                turn.lastAssistantEntry = entry;
            }

            return;
        }

        if (entry.kind === "toolResult") {
            this.#toolResult(session, entry);
        }
    }

    #streamBlocks(blocks: HadalBlock[]): { text: string; thinking: string } {
        return {
            text: blockText(blocks, "text"),
            thinking: blockText(blocks, "thinking"),
        };
    }

    #live(session: Session, live: HadalLive): void {
        const generation = live.generation;

        if (generation === undefined) {
            session.streamState = undefined;
        } else {
            const blocks = generation.message?.blocks ?? [];
            const { text: texts, thinking: thinks } = this.#streamBlocks(blocks);
            const attempt = typeof generation.attempt === "number" ? generation.attempt : 0;
            let stream = session.streamState;
            const continues =
                stream !== undefined &&
                stream.attempt === attempt &&
                texts.startsWith(stream.text) &&
                thinks.startsWith(stream.thinking);

            if (stream === undefined || !continues) {
                stream = {
                    messageId: this.#messageId(session),
                    text: "",
                    thinking: "",
                    attempt,
                };
                session.streamState = stream;
            }

            const thinkingDelta = thinks.slice(stream.thinking.length);

            if (thinkingDelta !== "") {
                stream.thinking = thinks;
                this.#chunk(session, "agent_thought_chunk", stream.messageId, thinkingDelta);
            }

            const textDelta = texts.slice(stream.text.length);

            if (textDelta !== "") {
                stream.text = texts;
                this.#chunk(session, "agent_message_chunk", stream.messageId, textDelta);
            }
        }

        for (const tool of live.tools ?? []) {
            this.#toolSlot(session, tool);
        }
    }

    #assistantEntry(session: Session, entry: HadalEntry): void {
        const blocks = entry.blocks ?? [];
        const { text: texts, thinking: thinks } = this.#streamBlocks(blocks);
        const stream = session.streamState;
        let messageId: string;

        if (
            stream !== undefined &&
            texts.startsWith(stream.text) &&
            thinks.startsWith(stream.thinking)
        ) {
            messageId = stream.messageId;
            const thinkingDelta = thinks.slice(stream.thinking.length);

            if (thinkingDelta !== "") {
                this.#chunk(session, "agent_thought_chunk", messageId, thinkingDelta);
            }

            const textDelta = texts.slice(stream.text.length);

            if (textDelta !== "") {
                this.#chunk(session, "agent_message_chunk", messageId, textDelta);
            }
        } else {
            messageId = this.#messageId(session);

            if (thinks !== "") {
                this.#chunk(session, "agent_thought_chunk", messageId, thinks);
            }

            if (texts !== "") {
                this.#chunk(session, "agent_message_chunk", messageId, texts);
            }
        }

        session.streamState = undefined;

        let index = 0;

        for (const block of blocks) {
            if (block.type === "toolCall") {
                const id =
                    typeof block.id === "string" && block.id !== ""
                        ? block.id
                        : `entry-${entry.id}-call-${index}`;

                this.#ensureToolCall(session, {
                    id,
                    name: typeof block.name === "string" && block.name !== "" ? block.name : "tool",
                    args: block.args,
                    status: "pending",
                });
            }

            index += 1;
        }
    }

    #ensureToolCall(
        session: Session,
        call: {
            id: string;
            name: string;
            args?: unknown;
            status?: ToolStatus;
            title?: string;
            kind?: ToolKind;
        },
    ): ToolState {
        const existing = session.toolCalls.get(call.id);

        if (existing !== undefined) {
            return existing;
        }

        const title = call.title ?? toolTitle(call.name, call.args);
        const kind = call.kind ?? toolKind(call.name);
        const status = call.status ?? "pending";
        const locations = toolLocations(call.name, call.args, session.cwd);

        this.#notifyUpdate(session, {
            sessionUpdate: "tool_call",
            toolCallId: call.id,
            title,
            name: call.name,
            kind,
            status,
            ...(call.args === undefined ? {} : { rawInput: call.args }),
            ...(locations.length === 0 ? {} : { locations }),
        });

        const state: ToolState = {
            callId: call.id,
            name: call.name,
            title,
            kind,
            status,
            output: "",
            resultDone: false,
        };

        session.toolCalls.set(call.id, state);

        return state;
    }

    #toolSlot(
        session: Session,
        slot: { callId: string; name: string; status: string; output?: string },
    ): void {
        if (typeof slot.callId !== "string" || slot.callId === "") {
            return;
        }

        let known = session.toolCalls.get(slot.callId);

        if (known === undefined) {
            known = this.#ensureToolCall(session, {
                id: slot.callId,
                name: typeof slot.name === "string" && slot.name !== "" ? slot.name : "tool",
                status: "pending",
            });
        }

        if (known.resultDone) {
            return;
        }

        if (liveToolInProgress(slot.status) && known.status !== "in_progress") {
            known.status = "in_progress";
            this.#notifyUpdate(session, {
                sessionUpdate: "tool_call_update",
                toolCallId: slot.callId,
                status: "in_progress",
            });
        }

        if (typeof slot.output === "string" && slot.output !== "" && slot.output !== known.output) {
            known.output = slot.output;
            this.#notifyUpdate(session, {
                sessionUpdate: "tool_call_update",
                toolCallId: slot.callId,
                content: [{ type: "content", content: { type: "text", text: slot.output } }],
            });
        }
    }

    #toolResult(session: Session, entry: HadalEntry): void {
        const callId =
            typeof entry.callId === "string" && entry.callId !== ""
                ? entry.callId
                : `result-${entry.id}`;
        let known = session.toolCalls.get(callId);

        if (known === undefined) {
            known = this.#ensureToolCall(session, {
                id: callId,
                name: typeof entry.name === "string" && entry.name !== "" ? entry.name : "tool",
                status: "pending",
            });
        }

        if (known.resultDone) {
            return;
        }

        known.resultDone = true;
        known.status = entry.isError === true ? "failed" : "completed";

        const text = typeof entry.text === "string" ? entry.text : "";
        const content =
            text === "" ? undefined : [{ type: "content", content: { type: "text", text } }];

        this.#notifyUpdate(session, {
            sessionUpdate: "tool_call_update",
            toolCallId: callId,
            status: known.status,
            ...(content === undefined ? {} : { content }),
        });
    }

    #seeApproval(session: Session, approval: HadalApproval): void {
        if (typeof approval?.id !== "string" || approval.id === "") {
            return;
        }

        if (session.seenApprovals.has(approval.id)) {
            return;
        }

        session.seenApprovals.add(approval.id);

        if (approval.form !== undefined) {
            this.#log(
                `approval ${approval.id} is an ask with fields; answer it in the HADAL browser, not over ACP`,
            );

            return;
        }

        const tool =
            typeof approval.tool === "string" && approval.tool !== "" ? approval.tool : "tool";
        const subject = typeof approval.subject === "string" ? approval.subject : "";
        const reason = typeof approval.reason === "string" ? approval.reason : "";
        const callId =
            typeof approval.callId === "string" && approval.callId !== ""
                ? approval.callId
                : approval.id;
        let known = session.toolCalls.get(callId);

        if (known === undefined) {
            known = this.#ensureToolCall(session, {
                id: callId,
                name: tool,
                status: "pending",
                title: oneLine(subject === "" ? tool : `${tool}: ${subject}`, 120),
                kind: toolKind(tool),
            });
        }

        const record: Record<string, unknown> = {
            toolCallId: callId,
            title: known.title,
            name: tool,
            kind: known.kind,
            status: "pending",
        };

        if (reason !== "") {
            record.content = [{ type: "content", content: { type: "text", text: reason } }];
        }

        void this.#requestPermission(session, approval.id, record).catch((error: unknown) => {
            this.#log(`permission request failed: ${oneLine(messageOf(error), 200)}`);
        });
    }

    async #requestPermission(
        session: Session,
        approvalId: string,
        toolCall: Record<string, unknown>,
    ): Promise<void> {
        let allow = false;

        try {
            const raw = await this.#peer.request(ACP_METHODS.sessionRequestPermission, {
                sessionId: session.acpId,
                toolCall,
                options: PERMISSION_OPTIONS,
            });

            if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
                const outcome = (raw as Record<string, unknown>).outcome;

                if (typeof outcome === "object" && outcome !== null && !Array.isArray(outcome)) {
                    const value = outcome as Record<string, unknown>;

                    if (value.outcome === "selected" && typeof value.optionId === "string") {
                        allow = value.optionId === "allow";
                    }
                }
            }
        } catch (error) {
            if (this.#closing || session.closed) {
                return;
            }

            this.#log(
                `permission request for ${approvalId} failed: ${oneLine(messageOf(error), 200)}; denying`,
            );
            allow = false;
        }

        if (this.#closing || session.closed) {
            return;
        }

        try {
            await this.#client.answerApproval(approvalId, allow);
        } catch (error) {
            this.#log(`could not answer approval ${approvalId}: ${oneLine(messageOf(error), 200)}`);
        }
    }

    // ─── Replay for session/load ──────────────────────────────────────────

    #replayEntry(session: Session, entry: HadalEntry): void {
        if (entry.kind === "user") {
            const text = typeof entry.text === "string" ? entry.text : "";

            if (text !== "") {
                this.#chunk(session, "user_message_chunk", `hadal-replay-user-${entry.id}`, text);
            }

            return;
        }

        if (entry.kind === "assistant") {
            const messageId = `hadal-replay-assistant-${entry.id}`;
            let index = 0;

            for (const block of entry.blocks ?? []) {
                if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
                    this.#chunk(session, "agent_message_chunk", messageId, block.text);
                } else if (
                    block.type === "thinking" &&
                    block.redacted !== true &&
                    typeof block.text === "string" &&
                    block.text !== ""
                ) {
                    this.#chunk(session, "agent_thought_chunk", messageId, block.text);
                } else if (block.type === "toolCall") {
                    const id =
                        typeof block.id === "string" && block.id !== ""
                            ? block.id
                            : `entry-${entry.id}-call-${index}`;

                    this.#ensureToolCall(session, {
                        id,
                        name:
                            typeof block.name === "string" && block.name !== ""
                                ? block.name
                                : "tool",
                        args: block.args,
                        status: "pending",
                    });
                }

                index += 1;
            }

            if (typeof entry.error === "string" && entry.error !== "") {
                this.#chunk(session, "agent_message_chunk", messageId, `Error: ${entry.error}`);
            }

            return;
        }

        if (entry.kind === "toolResult") {
            this.#toolResult(session, entry);
        }
    }

    // ─── Protocol output helpers ──────────────────────────────────────────

    #messageId(session: Session): string {
        session.messageSerial += 1;

        return `hadal-${session.convId}-${session.messageSerial}`;
    }

    #notifyUpdate(session: Session, update: Record<string, unknown>): void {
        if (this.#closing) {
            return;
        }

        this.#peer.notify(ACP_METHODS.sessionUpdate, { sessionId: session.acpId, update });
    }

    #chunk(session: Session, kind: string, messageId: string, text: string): void {
        if (text === "") {
            return;
        }

        this.#notifyUpdate(session, {
            sessionUpdate: kind,
            messageId,
            content: { type: "text", text },
        });
    }

    // ─── Disconnect cleanup ───────────────────────────────────────────────

    /** Stop streams, abort active HADAL runs, and settle pending prompt requests. Runs are not left orphaned. */
    async dispose(): Promise<void> {
        if (this.#closing) {
            return;
        }

        this.#closing = true;
        const aborts: Promise<void>[] = [];

        for (const session of this.#sessions.values()) {
            session.closed = true;

            const turn = session.activeTurn;

            if (turn !== undefined && !turn.finished) {
                turn.cancelRequested = true;
                turn.finished = true;
                session.activeTurn = undefined;
                aborts.push(
                    this.#client.abort(session.convId).catch((error: unknown) => {
                        this.#log(
                            `disconnect abort for ${session.acpId} failed: ${oneLine(messageOf(error), 200)}`,
                        );
                    }),
                );
                turn.reject(new RpcError(-32800, "Client disconnected"));
            }

            session.stream.stop();
        }

        this.#sessions.clear();

        await Promise.allSettled(aborts);
    }
}
