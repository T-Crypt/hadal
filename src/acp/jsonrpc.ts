/**
 * Newline-delimited JSON-RPC 2.0 over a pair of streams: ACP's transport. A line is one message, stdout carries only
 * protocol messages, and parse errors, invalid requests, unknown methods and cancelled requests use JSON-RPC codes.
 * Messages are answered asynchronously, in whatever order they finish, so a long prompt does not block cancellation or
 * permission answers.
 */

export type JsonRpcId = string | number | null;

export type JsonRpcMessage =
    | { jsonrpc: "2.0"; id: JsonRpcId; result: unknown }
    | {
          jsonrpc: "2.0";
          id: JsonRpcId;
          error: { code: number; message: string; data?: unknown };
      }
    | { jsonrpc: "2.0"; method: string; params?: unknown; id?: JsonRpcId };

export const ERROR_CODES = {
    parseError: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internalError: -32603,
    authRequired: -32000,
    resourceNotFound: -32002,
    requestCancelled: -32800,
} as const;

/** An error that goes back as a JSON-RPC error response with this code, message and optional data. */
export class RpcError extends Error {
    readonly code: number;
    readonly data: unknown;

    constructor(code: number, message: string, data?: unknown) {
        super(message);
        this.name = "RpcError";
        this.code = code;
        this.data = data;
    }
}

export interface RpcHandlers {
    /** Handle a client request. Throwing RpcError answers with its code; any other error becomes -32603. */
    request(method: string, params: unknown, id: JsonRpcId): Promise<unknown> | unknown;
    /** Handle a client notification. A notification gets no response, even on failure. */
    notification(method: string, params: unknown): void | Promise<void>;
    /** Diagnostics go to stderr, never stdout. */
    log(line: string): void;
}

interface PendingRequest {
    resolve(value: unknown): void;
    reject(error: RpcError): void;
}

const isId = (value: unknown): value is JsonRpcId =>
    typeof value === "string" || typeof value === "number" || value === null;

const hasOwn = (value: object, name: string): boolean =>
    Object.prototype.hasOwnProperty.call(value, name);

export class JsonRpcConnection {
    readonly #handlers: RpcHandlers;
    readonly #write: (text: string) => void;
    readonly #pending = new Map<JsonRpcId, PendingRequest>();
    #nextId = 1;
    #closed = false;

    constructor(handlers: RpcHandlers, write: (text: string) => void) {
        this.#handlers = handlers;
        this.#write = write;
    }

    get closed(): boolean {
        return this.#closed;
    }

    /** Stop accepting messages and fail every request still waiting for the client. */
    close(reason = "Connection closed"): void {
        if (this.#closed) {
            return;
        }

        this.#closed = true;

        for (const pending of this.#pending.values()) {
            pending.reject(new RpcError(ERROR_CODES.internalError, reason));
        }

        this.#pending.clear();
    }

    /** Send a notification (no id, no response expected). */
    notify(method: string, params?: unknown): void {
        if (this.#closed) {
            return;
        }

        this.#send({
            jsonrpc: "2.0",
            method,
            ...(params === undefined ? {} : { params }),
        });
    }

    /** Send a request to the client and wait for its response. Permission requests use this. */
    request(method: string, params?: unknown): Promise<unknown> {
        if (this.#closed) {
            return Promise.reject(new RpcError(ERROR_CODES.internalError, "Connection closed"));
        }

        const id = `hadal-${this.#nextId++}`;

        return new Promise<unknown>((resolve, reject) => {
            this.#pending.set(id, { resolve, reject });
            this.#send({
                jsonrpc: "2.0",
                id,
                method,
                ...(params === undefined ? {} : { params }),
            });
        });
    }

    /** Take one line from the input stream. */
    receive(line: string): void {
        if (this.#closed) {
            return;
        }

        if (line.trim() === "") {
            return;
        }

        let value: unknown;

        try {
            value = JSON.parse(line);
        } catch {
            this.#error(null, ERROR_CODES.parseError, "Parse error");

            return;
        }

        if (Array.isArray(value)) {
            // ACP does not use JSON-RPC batches: answer a batch with one Invalid Request.
            this.#error(null, ERROR_CODES.invalidRequest, "Invalid Request");

            return;
        }

        if (typeof value !== "object" || value === null) {
            this.#error(null, ERROR_CODES.invalidRequest, "Invalid Request");

            return;
        }

        const message = value as Record<string, unknown>;

        if (message.jsonrpc !== "2.0") {
            this.#error(
                isId(message.id) ? message.id : null,
                ERROR_CODES.invalidRequest,
                "Invalid Request",
            );

            return;
        }

        if (hasOwn(message, "method") && typeof message.method !== "string") {
            this.#error(
                isId(message.id) ? message.id : null,
                ERROR_CODES.invalidRequest,
                "Invalid Request",
            );

            return;
        }

        if (typeof message.method === "string") {
            const hasId = hasOwn(message, "id");
            const id = message.id;

            if (hasId && !isId(id)) {
                this.#error(null, ERROR_CODES.invalidRequest, "Invalid Request");

                return;
            }

            const params = message.params;

            if (params !== undefined && (typeof params !== "object" || params === null)) {
                if (hasId) {
                    this.#error(id as JsonRpcId, ERROR_CODES.invalidParams, "Invalid params");
                }

                return;
            }

            const method = message.method;

            if (hasId) {
                const requestId = id as JsonRpcId;
                // Start handling now, in arrival order, before the next line is read; answer when it settles.
                let answer: Promise<unknown> | unknown;

                try {
                    answer = this.#handlers.request(method, params, requestId);
                } catch (error) {
                    answer = Promise.reject(error);
                }

                Promise.resolve(answer).then(
                    (result) => {
                        if (!this.#closed) {
                            this.#send({
                                jsonrpc: "2.0",
                                id: requestId,
                                result: result ?? null,
                            });
                        }
                    },
                    (error: unknown) => {
                        if (this.#closed) {
                            return;
                        }

                        const rpc =
                            error instanceof RpcError
                                ? error
                                : new RpcError(
                                      ERROR_CODES.internalError,
                                      error instanceof Error ? error.message : "Internal error",
                                  );

                        this.#error(requestId, rpc.code, rpc.message, rpc.data);
                    },
                );
            } else {
                try {
                    const done = this.#handlers.notification(method, params);

                    if (done instanceof Promise) {
                        done.catch((error: unknown) => {
                            this.#handlers.log(
                                `notification ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
                            );
                        });
                    }
                } catch (error) {
                    this.#handlers.log(
                        `notification ${method} failed: ${error instanceof Error ? error.message : String(error)}`,
                    );
                }
            }

            return;
        }

        if (hasOwn(message, "id")) {
            const id = message.id;

            if (!isId(id)) {
                this.#error(null, ERROR_CODES.invalidRequest, "Invalid Request");

                return;
            }

            if (!hasOwn(message, "result") && !hasOwn(message, "error")) {
                this.#error(id, ERROR_CODES.invalidRequest, "Invalid Request");

                return;
            }

            const pending = this.#pending.get(id);

            if (pending === undefined) {
                this.#handlers.log(`response for unknown request ${String(id)}`);

                return;
            }

            this.#pending.delete(id);

            if (message.error !== undefined && message.error !== null) {
                const error = message.error as {
                    code?: unknown;
                    message?: unknown;
                    data?: unknown;
                };

                pending.reject(
                    new RpcError(
                        typeof error.code === "number" ? error.code : ERROR_CODES.internalError,
                        typeof error.message === "string" ? error.message : "Request failed",
                        error.data,
                    ),
                );
            } else {
                pending.resolve(message.result);
            }

            return;
        }

        this.#error(null, ERROR_CODES.invalidRequest, "Invalid Request");
    }

    #error(id: JsonRpcId, code: number, message: string, data?: unknown): void {
        if (this.#closed) {
            return;
        }

        this.#send({
            jsonrpc: "2.0",
            id,
            error: { code, message, ...(data === undefined ? {} : { data }) },
        });
    }

    #send(message: JsonRpcMessage): void {
        if (this.#closed) {
            return;
        }

        try {
            this.#write(`${JSON.stringify(message)}\n`);
        } catch (error) {
            this.#handlers.log(
                `could not write a protocol message: ${error instanceof Error ? error.message : String(error)}`,
            );
            this.close("Output closed");
        }
    }
}
