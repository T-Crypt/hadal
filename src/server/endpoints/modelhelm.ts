/**
 * ModelHelm delegation boundary. ModelHelm is not an OpenAI-compatible HTTP gateway: its verified public contract
 * (read 2026-12-23 from T-Crypt/ModelHelm main, last commit 2026-08-26) is an MCP stdio server (`MCPServer("modelhelm")`
 * in `src/modelhelm/mcp/server.py`) with tools get_status, list_models, recommend_model, classify_task, delegate_task,
 * get_task_status, cancel_task, and resume_task. Its only model runtime is LM Studio, configured by
 * `modelhelm.yaml` `runtimes.lm-studio.endpoint` (default `http://localhost:1234`), which it calls as
 * `GET {endpoint}/api/v0/models` and `POST {endpoint}/v1/chat/completions`. So HADAL can use that LM Studio endpoint
 * directly as an `openai` endpoint, while ModelHelm's MCP contract needs an MCP client adapter that is not wired here.
 */
export const MODELHELM_CONTRACT = Object.freeze({
    repository: "https://github.com/T-Crypt/ModelHelm",
    checked: "2026-12-23",
    branch: "main",
    lastCommit: "2026-08-26",
    language: "Python 0.1.0",
    license: "GPL-3.0",
    transport: "mcp-stdio" as const,
    server: 'MCPServer("modelhelm") in src/modelhelm/mcp/server.py; main() calls server.mcp.run()',
    tools: Object.freeze([
        "get_status",
        "list_models",
        "recommend_model",
        "classify_task",
        "delegate_task",
        "get_task_status",
        "cancel_task",
        "resume_task",
    ]),
    config: "modelhelm.yaml; runtimes.lm-studio.endpoint defaults to http://localhost:1234",
    runtimeCalls: Object.freeze([
        "GET {lm_studio.endpoint}/api/v0/models",
        "POST {lm_studio.endpoint}/v1/chat/completions",
    ]),
    httpGateway: false,
    notes: "No HTTP server or OpenAI-compatible proxy of its own. delegate_task runs ModelHelm's own local agent loop against LM Studio with policy gates and does not stream a chat completion. Use the configured LM Studio endpoint as an openai endpoint, or supply a future MCP client ModelHelmAdapter.",
});

export type ModelHelmStatus = {
    available: boolean;
    transport: "mcp-stdio";
    checkedAt: number;
    contract: typeof MODELHELM_CONTRACT;
    reason?: string;
    tools?: string[];
};

/** The clean adapter boundary for a future MCP client or an operator-provided bridge. */
export interface ModelHelmAdapter {
    status(): Promise<ModelHelmStatus>;
    /** Optional routing preview from ModelHelm's `recommend_model` tool. */
    recommend?(description: string): Promise<string | undefined>;
}

/** Default boundary: reports the verified MCP contract and why no HTTP endpoint is invented. */
export class UnconfiguredModelHelmAdapter implements ModelHelmAdapter {
    readonly #now: () => number;

    constructor(now: () => number = Date.now) {
        this.#now = now;
    }

    status(): Promise<ModelHelmStatus> {
        return Promise.resolve({
            available: false,
            transport: "mcp-stdio",
            checkedAt: this.#now(),
            contract: MODELHELM_CONTRACT,
            reason: "ModelHelm exposes an MCP stdio server, not an HTTP gateway. Use its configured LM Studio endpoint as an openai endpoint, or provide a ModelHelmAdapter over MCP.",
        });
    }
}

/** The boundary status before the adapter has been asked. */
export function uncheckedModelHelmStatus(now: number): ModelHelmStatus {
    return {
        available: false,
        transport: "mcp-stdio",
        checkedAt: now,
        contract: MODELHELM_CONTRACT,
        reason: "ModelHelm adapter has not been checked yet.",
    };
}
