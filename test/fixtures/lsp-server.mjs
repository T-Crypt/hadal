// A fake stdio language server for tests: Content-Length framed JSON-RPC on stdin and stdout.
import { writeFileSync } from "node:fs";

if (process.env.LSP_TEST_PID_FILE) {
    writeFileSync(process.env.LSP_TEST_PID_FILE, String(process.pid));
}

const hangInitialize = process.env.LSP_TEST_HANG_INIT === "1";
const failInitialize = process.env.LSP_TEST_FAIL_INIT === "1";
const infoFile = process.env.LSP_TEST_INFO_FILE;
const info = {};
let buffer = Buffer.alloc(0);

function record(patch) {
    if (infoFile === undefined) {
        return;
    }

    Object.assign(info, patch);
    writeFileSync(infoFile, JSON.stringify(info));
}

function send(message) {
    const body = Buffer.from(JSON.stringify(message), "utf8");
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii");

    process.stdout.write(Buffer.concat([header, body]));
}

function respond(id, result) {
    send({ jsonrpc: "2.0", id, result });
}

function error(id, code, message) {
    send({ jsonrpc: "2.0", id, error: { code, message } });
}

function notify(method, params) {
    send({ jsonrpc: "2.0", method, params });
}

function diagnosticsFor(text) {
    const diagnostics = [];

    for (const [line, content] of text.split(/\r?\n/).entries()) {
        const errorAt = content.indexOf("ERROR");

        if (errorAt >= 0) {
            diagnostics.push({
                range: {
                    start: { line, character: errorAt },
                    end: { line, character: errorAt + 5 },
                },
                severity: 1,
                code: "E100",
                source: "fake-lsp",
                message: "Unexpected token ERROR",
            });
        }

        const warnAt = content.indexOf("WARN");

        if (warnAt >= 0) {
            diagnostics.push({
                range: {
                    start: { line, character: warnAt },
                    end: { line, character: warnAt + 4 },
                },
                severity: 2,
                code: "W100",
                source: "fake-lsp",
                message: "Warning here",
            });
        }
    }

    return diagnostics;
}

function publish(textDocument) {
    if (textDocument === undefined || typeof textDocument.uri !== "string") {
        return;
    }

    const text = typeof textDocument.text === "string" ? textDocument.text : "";

    notify("textDocument/publishDiagnostics", {
        uri: textDocument.uri,
        ...(typeof textDocument.version === "number" ? { version: textDocument.version } : {}),
        diagnostics: diagnosticsFor(text),
    });
}

const state = new Map();

function handle(message) {
    if (message.method === undefined) {
        return;
    }

    if (message.id === undefined) {
        if (message.method === "exit") {
            process.exit(0);
        }

        return;
    }

    const { id, method, params } = message;

    if (method === "initialize") {
        if (hangInitialize) {
            return;
        }

        if (failInitialize) {
            error(id, -32000, "initialization refused");

            return;
        }

        record({
            rootUri: params?.rootUri,
            rootPath: params?.rootPath,
            ...(params?.initializationOptions === undefined
                ? {}
                : { initializationOptions: params.initializationOptions }),
        });
        respond(id, {
            capabilities: { textDocumentSync: 1 },
            serverInfo: { name: "fake-lsp", version: "1.0.0" },
        });

        return;
    }

    if (method === "shutdown") {
        respond(id, null);

        return;
    }

    if (method === "textDocument/didOpen" || method === "textDocument/didChange") {
        respond(id, null);

        return;
    }

    error(id, -32601, `Method not found: ${method}`);
}

process.stdin.on("data", (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    for (;;) {
        const headerEnd = buffer.indexOf("\r\n\r\n");

        if (headerEnd < 0) {
            return;
        }

        const header = buffer.subarray(0, headerEnd).toString("ascii");
        const match = /content-length:\s*(\d+)/i.exec(header);

        if (match === null) {
            buffer = buffer.subarray(headerEnd + 4);
            continue;
        }

        const length = Number(match[1]);
        const start = headerEnd + 4;

        if (buffer.length < start + length) {
            return;
        }

        const raw = buffer.subarray(start, start + length).toString("utf8");

        buffer = buffer.subarray(start + length);

        let message;

        try {
            message = JSON.parse(raw);
        } catch {
            continue;
        }

        if (message.method === "textDocument/didOpen") {
            const document = message.params?.textDocument;

            if (document !== undefined) {
                record({ languageId: document.languageId, uri: document.uri });
                state.set(document.uri, document);

                setTimeout(() => publish(document), 10);
            }

            continue;
        }

        if (message.method === "textDocument/didChange") {
            const uri = message.params?.textDocument?.uri;
            const text = message.params?.contentChanges?.[0]?.text;
            const previous = state.get(uri);
            const document = {
                uri,
                languageId: previous?.languageId ?? "plaintext",
                version: message.params?.textDocument?.version,
                text,
            };

            state.set(uri, document);
            setTimeout(() => publish(document), 10);
            continue;
        }

        handle(message);
    }
});

process.stdin.on("end", () => process.exit(0));
