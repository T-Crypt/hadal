/**
 * Run ledger: durable run outcomes, tool failures, recall hints, metabolism proposals, and owner decisions over a small
 * SQLite store at `<dataDir>/ledger.sqlite`. Core records runs and approvals; this module hooks tool calls and repairs,
 * serves owner-only routes, and runs the optional nightly review when enabled.
 */
import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import type { ExtensionWeb, HadalHost, WebHandler, WebRequest } from "../host.ts";

/** How long after startup the nightly review first looks, then once a day. */
const FIRST_RUN_MS = 5 * 60 * 1000;
const EVERY_RUN_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

function outputText(output: unknown): string | undefined {
    if (typeof output === "string") {
        return output;
    }

    if (!Array.isArray(output)) {
        return undefined;
    }

    const text = output
        .map((item: unknown) =>
            item !== null &&
            typeof item === "object" &&
            (item as { type?: unknown }).type === "text" &&
            typeof (item as { text?: unknown }).text === "string"
                ? (item as { text: string }).text
                : "",
        )
        .join("\n");

    return text === "" ? undefined : text;
}

function withHint<T extends { output?: unknown; diagnostics?: readonly unknown[] }>(
    result: T,
    hint: string,
): T {
    const output = Array.isArray(result.output) ? result.output : [];
    const diagnostics = Array.isArray(result.diagnostics) ? result.diagnostics : [];

    return {
        ...result,
        output: [...output, { type: "text", text: `\n[ledger recall] ${hint}` }],
        diagnostics: [
            ...diagnostics,
            { severity: "info", code: "ledger_recall", message: `Recall hint: ${hint}` },
        ],
    } as T;
}

export default function createLedger(host: HadalHost, web: ExtensionWeb) {
    web.settings([
        {
            name: "hints",
            label: "Recall hints in failed tool results",
            description:
                "When a tool fails with a signature whose fix the ledger has seen, add a short recall hint to the result. Off by default because it adds text to the model's context.",
            type: "boolean",
            default: false,
        },
        {
            name: "nightlyReview",
            label: "Nightly metabolism review",
            description:
                "Once a day, turn repeated ledger evidence into proposals awaiting the owner's approval. Proposals are never applied automatically.",
            type: "boolean",
            default: false,
        },
        {
            name: "modelReview",
            label: "Let the nightly review ask a local model",
            description:
                "With the nightly review on, also ask a local model for proposals when the local engine is idle. Never uses a cloud model or loads a model during tests; skips when idle status is unavailable.",
            type: "boolean",
            default: false,
        },
        {
            name: "model",
            label: "Local model for the nightly review",
            description:
                "provider/modelId for the optional model-assisted review. It must be a local model (loopback, LAN, or tailnet). Default: llama-swap/fast.",
            type: "text",
            default: "llama-swap/fast",
            placeholder: "llama-swap/fast",
        },
        {
            name: "retentionDays",
            label: "Ledger retention (days)",
            description:
                "Runs, tool events, and recalls older than this are pruned after a write and on close. Row caps also bound the file.",
            type: "number",
            default: 90,
            min: 1,
            max: 3650,
        },
    ]);

    const ledger = host.ledger;

    if (ledger === undefined) {
        return defineExtension({ name: "pocket-ledger" });
    }

    const handle =
        (run: (request: WebRequest) => unknown): WebHandler =>
        async (request) => {
            try {
                return await run(request);
            } catch (error) {
                const status = (error as { status?: unknown } | null)?.status;

                if (
                    error instanceof Error &&
                    typeof status === "number" &&
                    status >= 400 &&
                    status <= 599
                ) {
                    throw web.error(status, error.message);
                }

                throw error;
            }
        };

    const numberParam = (request: WebRequest, name: string): number | undefined => {
        const raw = request.query.get(name);

        if (raw === null || raw === "") {
            return undefined;
        }

        const value = Number(raw);

        if (!Number.isFinite(value) || value <= 0) {
            throw web.error(400, `${name} must be a positive number`);
        }

        return value;
    };

    web.route(
        "GET",
        "summary",
        handle(async (request) => {
            await ledger.flush();
            const days = numberParam(request, "days");
            const top = numberParam(request, "top");

            return ledger.summary({
                ...(days === undefined ? {} : { since: Date.now() - days * DAY_MS }),
                ...(top === undefined ? {} : { top }),
            });
        }),
    );
    web.route(
        "GET",
        "errors",
        handle(async (request) => {
            await ledger.flush();
            const days = numberParam(request, "days");
            const limit = numberParam(request, "limit");

            return ledger.errors({
                ...(days === undefined ? {} : { since: Date.now() - days * DAY_MS }),
                ...(limit === undefined ? {} : { limit }),
            });
        }),
    );
    web.route(
        "GET",
        "proposals",
        handle(async (request) => {
            await ledger.flush();
            const status = request.query.get("status");

            if (
                status !== null &&
                status !== "proposed" &&
                status !== "approved" &&
                status !== "rejected"
            ) {
                throw web.error(400, "status is proposed, approved, or rejected");
            }

            return {
                schemaVersion: 1,
                proposals: ledger.proposals(status ?? undefined),
            };
        }),
    );
    web.route(
        "GET",
        "notes",
        handle(async () => {
            await ledger.flush();

            return { schemaVersion: 1, ...ledger.notes() };
        }),
    );
    web.route(
        "GET",
        "weekly",
        handle(async (request) => {
            await ledger.flush();
            const days = numberParam(request, "days");

            return {
                schemaVersion: 1,
                ...ledger.weekly({ ...(days === undefined ? {} : { windowDays: days }) }),
            };
        }),
    );
    web.route(
        "GET",
        "health",
        handle(async () => {
            await ledger.flush();

            return ledger.health();
        }),
    );
    web.route(
        "GET",
        "hints",
        handle(async (request) => {
            const tool = request.query.get("tool");
            const signature = request.query.get("signature");

            if (tool === null || tool === "" || signature === null || signature === "") {
                throw web.error(400, "tool and signature are required");
            }

            const hint = ledger.recallHint({ tool, signature, source: "query" });

            return { schemaVersion: 1, hint: hint ?? null };
        }),
    );
    web.route(
        "POST",
        "review",
        handle(async (request) => {
            await ledger.flush();
            const model =
                request.body.model === true && web.setting("modelReview") === true ? true : false;
            const result = await ledger.runReview({
                now: Date.now(),
                model,
                modelSpec: String(web.setting("model") ?? "llama-swap/fast"),
            });

            return { schemaVersion: 1, ...result };
        }),
    );
    web.route(
        "POST",
        "model-review",
        handle(async () => {
            if (web.setting("modelReview") !== true) {
                return {
                    schemaVersion: 1,
                    skipped: "model review is off",
                    proposals: [],
                    created: 0,
                    updated: 0,
                };
            }

            await ledger.flush();

            return {
                schemaVersion: 1,
                ...(await ledger.runModelReview({
                    now: Date.now(),
                    modelSpec: String(web.setting("model") ?? "llama-swap/fast"),
                })),
            };
        }),
    );
    web.route(
        "POST",
        "proposals/:id/approve",
        handle(async (request) => {
            await ledger.flush();

            return ledger.approveProposal(request.params.id ?? "", {
                id: request.user.id,
                name: request.user.name,
            });
        }),
    );
    web.route(
        "POST",
        "proposals/:id/reject",
        handle(async (request) => {
            await ledger.flush();

            return ledger.rejectProposal(request.params.id ?? "", {
                id: request.user.id,
                name: request.user.name,
            });
        }),
    );
    web.route(
        "POST",
        "prune",
        handle(async () => {
            const result = ledger.prune();

            return result ?? { deleted: 0, bytes: 0 };
        }),
    );

    const apply = () => {
        const days = web.setting("retentionDays");
        const retentionDays = typeof days === "number" && days >= 1 ? Math.floor(days) : 90;

        ledger.configure({ bounds: { retentionDays } });
        scheduleNightly();
    };

    let timer: NodeJS.Timeout | undefined;
    let stopped = false;

    const scheduleNightly = () => {
        if (stopped) {
            return;
        }

        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }

        if (web.setting("nightlyReview") !== true) {
            return;
        }

        timer = setTimeout(() => {
            timer = undefined;
            void runNightly();
        }, FIRST_RUN_MS);
        timer.unref();
    };

    const runNightly = async () => {
        try {
            if (host.ledger !== undefined) {
                await host.ledger.flush();
                const reviewed = await host.ledger.runReview({
                    now: Date.now(),
                    model: web.setting("modelReview") === true,
                    modelSpec: String(web.setting("model") ?? "llama-swap/fast"),
                });

                if (reviewed.deterministic.created > 0) {
                    host.notice(
                        "info",
                        `Ledger review proposed ${String(reviewed.deterministic.created)} change(s) for the owner to approve.`,
                    );
                }
            }
        } catch (error) {
            host.notice(
                "warning",
                `Ledger nightly review failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }

        if (!stopped) {
            timer = setTimeout(() => {
                timer = undefined;
                void runNightly();
            }, EVERY_RUN_MS);
            timer.unref();
        }
    };

    apply();
    web.onDispose(web.onSettings(apply));
    web.onDispose(() => {
        stopped = true;

        if (timer !== undefined) {
            clearTimeout(timer);
            timer = undefined;
        }
    });

    return defineExtension({
        name: "pocket-ledger",
        hooks: [
            hook(ToolTask, {
                afterTool: (call, result, api) => {
                    if (host.ledger === undefined) {
                        return undefined;
                    }

                    const isError = result.isError === true;
                    const recorded = host.ledger.recordToolCall({
                        conversationId: Number(api.conversationId),
                        taskId: String(api.taskId),
                        callId: call.id,
                        tool: call.name,
                        isError,
                        diagnostics: result.diagnostics ?? [],
                        outputText: outputText(result.output),
                    });

                    if (
                        isError &&
                        recorded.recorded &&
                        recorded.signature !== undefined &&
                        web.setting("hints") === true
                    ) {
                        const hint = host.ledger.recallHint({
                            tool: call.name,
                            signature: recorded.signature,
                            conversationId: Number(api.conversationId),
                            source: "hint",
                        });

                        if (hint !== undefined) {
                            return withHint(result, hint);
                        }
                    }

                    return undefined;
                },
            }),
        ],
    });
}
