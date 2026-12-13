/**
 * `hadal run --json`: the same session view a terminal draws, as one JSON object per line for a machine reader. Nothing
 * here decides what a run does: it names the run and its session, then reports each step, tool call, usage change and
 * the final answer, and ends with the exit outcome. A human line never goes out in this mode.
 */

type Block = {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
};

type Entry = {
    id: number;
    kind: string;
    text?: string;
    name?: string;
    callId?: string;
    command?: string;
    blocks?: Block[];
    isError?: boolean;
    error?: string;
    summary?: string;
    file?: string;
    output?: string;
};

type Approval = { id: string; tool: string; subject: string; reason?: string; form?: true };

type Stats = {
    cost?: number;
    cacheRate?: number;
    contextTokens?: number;
    tokensPerSec?: number;
    ttftMs?: number;
    contextEstimated?: boolean;
};

type Live = {
    busy: boolean;
    run?: number;
    generation?: {
        attempt?: number;
        message?: { blocks: Block[] };
        retry?: { at: number; error: string };
    };
    tools?: { callId: string; name: string; status: string; output?: string }[];
    limit?: { until?: number; reason?: string };
};

type View = {
    conversation?: { id: number; title?: string };
    entries?: Entry[];
    live?: Live;
    approvals?: Approval[];
    agent?: { model?: { provider: string; modelId: string } | null; modelName?: string };
    stats?: Stats;
};

export type JsonLine = Record<string, unknown>;

/** One JSON object per line, to stdout unless a test passes its own `write`. */
export class JsonFeed {
    readonly #session: number;
    readonly #write: (line: JsonLine) => void;
    #title: string | undefined;
    #run: number | undefined;
    #lastEntry = 0;
    #lastUser = 0;
    #lastAssistant = 0;
    #answer: string | undefined;
    #answerEntry: number | undefined;
    #failed = false;
    #busy = false;
    readonly #calls = new Set<string>();
    readonly #tools = new Set<string>();
    readonly #approvals = new Set<string>();
    #pending: Approval | undefined;
    #usage = "";
    #lastRetry = "";
    #lastLimit = "";
    #finished = false;

    constructor(options: { session: number; write?: (line: JsonLine) => void }) {
        this.#session = options.session;
        this.#write =
            options.write ?? ((line) => void process.stdout.write(`${JSON.stringify(line)}\n`));
    }

    get title(): string | undefined {
        return this.#title;
    }

    get run(): number | undefined {
        return this.#run;
    }

    get approval(): Approval | undefined {
        return this.#pending;
    }

    get answered(): boolean {
        return this.#lastAssistant > this.#lastUser;
    }

    get busy(): boolean {
        return this.#busy;
    }

    get failed(): boolean {
        return this.#failed;
    }

    /** Forget the answer markers before a new send, so `answered` means this send's answer. */
    sent(): void {
        this.#lastUser = 0;
        this.#lastAssistant = 0;
        this.#answer = undefined;
        this.#answerEntry = undefined;
        this.#failed = false;
    }

    takeApproval(): Approval | undefined {
        const approval = this.#pending;

        this.#pending = undefined;

        return approval;
    }

    /** A status line has nowhere to go: each line already stands on its own. */
    tick(): void {}

    /** The run is over. The answer and the outcome go out in `finish`. */
    settle(): void {}

    view(data: unknown): void {
        const view = data as View;

        if (view.conversation?.title !== undefined) {
            this.#title = view.conversation.title;
        }

        if (view.live?.run !== undefined && view.live.run !== this.#run) {
            this.#run = view.live.run;
            this.#emit({
                type: "run",
                run: this.#run,
                session: this.#session,
                ...(this.#title === undefined ? {} : { title: this.#title }),
                ...(modelName(view) === undefined ? {} : { model: modelName(view) }),
            });
        }

        if (view.entries !== undefined) {
            this.#entries(view.entries);
        }

        if (view.live !== undefined) {
            this.#live(view.live);
        }

        if (view.stats !== undefined) {
            this.#stats(view.stats);
        }

        for (const approval of view.approvals ?? []) {
            this.#approval(approval);
        }

        if (view.approvals !== undefined && view.approvals.length === 0) {
            this.#pending = undefined;
        }
    }

    /** The last answer, then how the command ended. Called once, from the command's `leave`. */
    finish(exit: number): void {
        if (this.#finished) {
            return;
        }

        this.#finished = true;

        if (this.#answer !== undefined) {
            this.#emit({
                type: "answer",
                run: this.#run,
                session: this.#session,
                entry: this.#answerEntry,
                text: this.#answer,
            });
        }

        this.#emit({
            type: "end",
            run: this.#run,
            session: this.#session,
            exit,
            outcome: exit === 0 ? "ok" : exit === 130 ? "interrupted" : "failed",
        });
    }

    #entries(entries: Entry[]): void {
        const fresh = entries
            .filter((entry) => entry.id > this.#lastEntry)
            .sort((a, b) => a.id - b.id);

        for (const entry of fresh) {
            this.#entry(entry);
            this.#lastEntry = Math.max(this.#lastEntry, entry.id);
        }
    }

    #entry(entry: Entry): void {
        switch (entry.kind) {
            case "user":
                this.#lastUser = Math.max(this.#lastUser, entry.id);
                this.#emit({
                    type: "step",
                    run: this.#run,
                    session: this.#session,
                    entry: entry.id,
                    role: "user",
                    text: entry.text ?? "",
                });

                return;

            case "assistant": {
                this.#lastAssistant = Math.max(this.#lastAssistant, entry.id);
                const text = (entry.blocks ?? [])
                    .filter((block) => block.type === "text")
                    .map((block) => block.text ?? "")
                    .join("");

                if (text !== "") {
                    this.#answer = text;
                    this.#answerEntry = entry.id;
                    this.#emit({
                        type: "step",
                        run: this.#run,
                        session: this.#session,
                        entry: entry.id,
                        role: "assistant",
                        text,
                    });
                }

                for (const block of entry.blocks ?? []) {
                    if (block.type === "toolCall") {
                        this.#call(block);
                    }
                }

                if (entry.error !== undefined) {
                    this.#failed = true;
                    this.#emit({
                        type: "step",
                        run: this.#run,
                        session: this.#session,
                        entry: entry.id,
                        role: "assistant",
                        error: entry.error,
                    });
                }

                return;
            }

            case "toolResult":
                this.#emit({
                    type: "tool_result",
                    run: this.#run,
                    session: this.#session,
                    entry: entry.id,
                    call: entry.callId,
                    name: entry.name,
                    ok: entry.isError !== true,
                    ...(entry.text === undefined ? {} : { output: entry.text }),
                });

                return;

            default:
                this.#emit({
                    type: "step",
                    run: this.#run,
                    session: this.#session,
                    entry: entry.id,
                    kind: entry.kind,
                    ...(entry.command === undefined ? {} : { command: entry.command }),
                    ...(entry.name === undefined ? {} : { name: entry.name }),
                    ...(entry.text === undefined ? {} : { text: entry.text }),
                    ...(entry.summary === undefined ? {} : { summary: entry.summary }),
                    ...(entry.output === undefined ? {} : { output: entry.output }),
                    ...(entry.file === undefined ? {} : { file: entry.file }),
                });

                return;
        }
    }

    #call(block: Block): void {
        const call = block.id ?? `${block.name}:${JSON.stringify(block.args ?? {})}`;

        if (this.#calls.has(call)) {
            return;
        }

        this.#calls.add(call);
        this.#emit({
            type: "tool",
            run: this.#run,
            session: this.#session,
            call,
            name: block.name,
            ...(block.args === undefined ? {} : { args: block.args }),
        });
    }

    #live(live: Live): void {
        this.#busy = live.busy;

        for (const block of live.generation?.message?.blocks ?? []) {
            if (block.type === "toolCall") {
                this.#call(block);
            }
        }

        for (const tool of live.tools ?? []) {
            const key = `${tool.callId}:${tool.status}`;

            if (this.#tools.has(key)) {
                continue;
            }

            this.#tools.add(key);
            this.#emit({
                type: "tool_status",
                run: this.#run,
                session: this.#session,
                call: tool.callId,
                name: tool.name,
                status: tool.status,
                ...(tool.output === undefined ? {} : { output: tool.output }),
            });
        }

        if (live.generation?.retry !== undefined) {
            const retry = JSON.stringify(live.generation.retry);

            if (retry !== this.#lastRetry) {
                this.#lastRetry = retry;
                this.#emit({
                    type: "retry",
                    run: this.#run,
                    session: this.#session,
                    attempt: live.generation.attempt,
                    ...live.generation.retry,
                });
            }
        }

        if (live.limit !== undefined) {
            const limit = JSON.stringify(live.limit);

            if (limit !== this.#lastLimit) {
                this.#lastLimit = limit;
                this.#emit({
                    type: "limit",
                    run: this.#run,
                    session: this.#session,
                    ...live.limit,
                });
            }
        }
    }

    #stats(stats: Stats): void {
        const line = JSON.stringify(stats);

        if (line === this.#usage) {
            return;
        }

        this.#usage = line;
        this.#emit({ type: "usage", run: this.#run, session: this.#session, ...stats });
    }

    #approval(approval: Approval): void {
        if (this.#approvals.has(approval.id)) {
            return;
        }

        this.#approvals.add(approval.id);
        this.#emit({ type: "approval", run: this.#run, session: this.#session, ...approval });

        if (approval.form !== true) {
            this.#pending = approval;
        }
    }

    #emit(line: JsonLine): void {
        this.#write(line);
    }
}

/** The model the session runs, as `provider/id`, when the view names it. */
function modelName(view: View): string | undefined {
    const model = view.agent?.model;

    return model === undefined || model === null ? undefined : `${model.provider}/${model.modelId}`;
}
