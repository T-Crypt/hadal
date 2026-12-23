/**
 * The ACP server's side of the HADAL protocol: the same HTTP API, event stream and owner sign-in that `hadal cli`
 * uses. Each ACP session is an ordinary durable HADAL conversation; this file only creates it, sends messages, answers
 * approvals and reads its live views.
 */
import { apiFetch, apiJson, type Me } from "../cli/client.ts";
import { followStream } from "../cli/events.ts";

export interface HadalSessionRow {
    id: number;
    title?: string;
    cwd: string;
    model?: string;
    busy?: boolean;
    failed?: boolean;
    failure?: string;
    updatedAt?: number;
    createdAt?: number;
    client?: "terminal";
}

export type HadalMe = Me;

export interface HadalBlock {
    type: string;
    text?: string;
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
    redacted?: boolean;
    partial?: boolean;
}

export interface HadalEntry {
    id: number;
    kind: string;
    text?: string;
    blocks?: HadalBlock[];
    error?: string;
    stopReason?: string;
    callId?: string;
    name?: string;
    isError?: boolean;
    summary?: string;
    [key: string]: unknown;
}

export interface HadalApproval {
    id: string;
    tool: string;
    subject: string;
    reason?: string;
    callId?: string;
    form?: unknown;
    createdAt?: number;
}

export interface HadalToolSlot {
    callId: string;
    name: string;
    status: string;
    output?: string;
}

export interface HadalLive {
    busy: boolean;
    run?: number;
    generation?: {
        attempt?: number;
        message?: { blocks?: HadalBlock[] };
        retry?: unknown;
    };
    tools?: HadalToolSlot[];
    limit?: unknown;
}

export interface HadalView {
    full?: boolean;
    conversation?: { id: number; title?: string };
    entries?: HadalEntry[];
    live?: HadalLive;
    approvals?: HadalApproval[];
    agent?: { model?: { provider: string; modelId: string } | null; modelName?: string };
    stats?: unknown;
}

export interface HadalSessionList {
    sessions: HadalSessionRow[];
}

export interface HadalStreamHandlers {
    onView(view: HadalView): void;
    onSessions(list: HadalSessionList): void;
    onLost(retryInMs: number): void;
    onError(error: Error): void;
}

export interface HadalStream {
    stop(): void;
}

export class HadalClient {
    readonly #url: string;
    readonly #token: string;
    readonly #log: (line: string) => void;

    constructor(options: { url: string; token: string; log: (line: string) => void }) {
        this.#url = options.url.replace(/\/$/, "");
        this.#token = options.token;
        this.#log = options.log;
    }

    async me(): Promise<HadalMe> {
        return apiJson<HadalMe>(this.#url, this.#token, "/api/me");
    }

    async listSessions(): Promise<HadalSessionRow[]> {
        return apiJson<HadalSessionRow[]>(this.#url, this.#token, "/api/sessions");
    }

    async session(id: number): Promise<HadalSessionRow> {
        return apiJson<HadalSessionRow>(this.#url, this.#token, `/api/sessions/${id}`);
    }

    async createSession(cwd: string): Promise<number> {
        const made = await apiJson<{ id: number }>(this.#url, this.#token, "/api/sessions", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cwd, client: "terminal" }),
        });

        return made.id;
    }

    /**
     * Give a session the model HADAL would start it with, the same way `hadal cli` does: the owner's default model,
     * else the router's local pair, else none (which a prompt will report).
     */
    async ensureModel(id: number): Promise<void> {
        const row = await this.session(id);

        if (row.model !== undefined) {
            return;
        }

        const me = await this.me();
        const chosen =
            me.server.defaultModel === undefined || me.server.defaultModel === null
                ? (me.models.find(
                      (entry) => entry.provider === "llama-swap" && entry.id === "agent",
                  ) ?? me.models.find((entry) => entry.provider === "llama-swap"))
                : {
                      provider: me.server.defaultModel.provider,
                      modelId: me.server.defaultModel.modelId,
                  };

        if (chosen === undefined) {
            throw new Error(
                "HADAL has no model chosen for new sessions. Pick one in HADAL first, then start the ACP session again.",
            );
        }

        const model =
            "modelId" in chosen ? chosen : { provider: chosen.provider, modelId: chosen.id };

        await apiJson(this.#url, this.#token, `/api/c/${id}/configure`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ model, thinkingLevel: "off" }),
        });
    }

    async submit(id: number, text: string): Promise<{ submissionId: number; requestId: string }> {
        return apiJson<{ submissionId: number; requestId: string }>(
            this.#url,
            this.#token,
            `/api/c/${id}/submit`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ text, requestId: crypto.randomUUID() }),
            },
        );
    }

    async abort(id: number): Promise<void> {
        await apiJson(this.#url, this.#token, `/api/c/${id}/abort`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
        });
    }

    /** Answer a waiting approval. False when it is no longer pending (answered elsewhere or stopped). */
    async answerApproval(id: string, allow: boolean): Promise<boolean> {
        const response = await apiFetch(
            this.#url,
            this.#token,
            `/api/approvals/${encodeURIComponent(id)}`,
            {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ allow }),
            },
        );

        if (response.status === 404) {
            return false;
        }

        if (!response.ok) {
            let detail = "";

            try {
                const body = (await response.json()) as {
                    error?: { message?: string } | string;
                };

                detail = typeof body.error === "string" ? body.error : (body.error?.message ?? "");
            } catch {
                detail = "";
            }

            throw new Error(
                `/api/approvals answered ${response.status}${detail === "" ? "" : `: ${detail}`}`,
            );
        }

        return true;
    }

    stream(conversation: number, handlers: HadalStreamHandlers): HadalStream {
        const controller = new AbortController();

        void followStream({
            url: this.#url,
            token: this.#token,
            conversation,
            protocol: 2,
            signal: controller.signal,
            onEvent: (event) => {
                if (event.name === "view") {
                    handlers.onView(event.data as HadalView);
                } else if (event.name === "sessions") {
                    handlers.onSessions(event.data as HadalSessionList);
                }
            },
            onLost: (retryInMs) => {
                if (!controller.signal.aborted) {
                    handlers.onLost(retryInMs);
                }
            },
        }).catch((error: unknown) => {
            if (!controller.signal.aborted) {
                this.#log(
                    `event stream for session ${conversation} failed: ${error instanceof Error ? error.message : String(error)}`,
                );
                handlers.onError(error instanceof Error ? error : new Error(String(error)));
            }
        });

        return {
            stop: () => controller.abort(),
        };
    }
}
