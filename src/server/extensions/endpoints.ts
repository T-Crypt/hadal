/**
 * Endpoint registry: owner-only routes to list configured OpenAI-compatible endpoints, their health, load, cache and
 * queue state, a selection preview, and an explicit refresh. Endpoint providers are also registered with HADAL's model
 * runtime, and requests on them take a fair per-model slot. No route returns a resolved key, command output, or header
 * value.
 */
import { defineExtension } from "@earendil-works/pi-durable";
import { describe } from "../errors.ts";
import type { ExtensionWeb, HadalHost, WebHandler, WebRequest } from "../host.ts";

export default function createEndpoints(host: HadalHost, web: ExtensionWeb) {
    const endpoints = host.endpoints;

    if (endpoints === undefined) {
        return defineExtension({ name: "pocket-endpoints" });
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

    web.route(
        "GET",
        "list",
        handle(() => {
            const status = endpoints.status();

            return {
                schemaVersion: 1,
                ...(endpoints.file === undefined ? {} : { file: endpoints.file }),
                ...(status.configError === undefined ? {} : { configError: status.configError }),
                endpoints: endpoints.list(),
            };
        }),
    );
    web.route(
        "GET",
        "status",
        handle(() => endpoints.status()),
    );
    web.route(
        "GET",
        "health",
        handle(() => endpoints.health()),
    );
    web.route(
        "GET",
        "select",
        handle((request) => {
            const model = request.query.get("model");

            if (model === null || model.trim() === "") {
                throw web.error(400, "model is required");
            }

            const session = request.query.get("session");
            const result = endpoints.select({
                model: model.trim(),
                ...(session === null || session === "" ? {} : { sessionId: session }),
            });

            return { schemaVersion: 1, ...result };
        }),
    );
    web.route(
        "POST",
        "refresh",
        handle(async (request) => {
            if (request.body.reload === true) {
                try {
                    endpoints.load();
                } catch (error) {
                    throw web.error(400, describe(error));
                }
            }

            return endpoints.refresh();
        }),
    );

    return defineExtension({ name: "pocket-endpoints" });
}
