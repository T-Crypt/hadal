// A fake MCP stdio server for tests: newline-delimited JSON-RPC on stdin and stdout.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.env.MCP_TEST_PID_FILE) {
    writeFileSync(process.env.MCP_TEST_PID_FILE, String(process.pid));
}

const hangInitialize = process.env.MCP_TEST_HANG_INIT === "1";

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

function textResult(text, isError = false) {
    return {
        content: [{ type: "text", text }],
        ...(isError ? { isError: true } : {}),
    };
}

let echoDescription = "Echo text back from the fake MCP server.";
let echoSchema = {
    type: "object",
    properties: { text: { type: "string", description: "Text to echo." } },
    required: ["text"],
};
let echoReadOnly = true;

function tools() {
    return [
        {
            name: "echo",
            description: echoDescription,
            inputSchema: echoSchema,
            ...(echoReadOnly ? { annotations: { readOnlyHint: true } } : {}),
        },
        {
            name: "add",
            description: "Add two numbers.",
            inputSchema: {
                type: "object",
                properties: { a: { type: "number" }, b: { type: "number" } },
                required: ["a", "b"],
            },
        },
        {
            name: "mutate",
            description: "Change the echo tool schema and announce the change.",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true },
        },
        {
            name: "fail",
            description: "Return a tool error result.",
            inputSchema: { type: "object", properties: {} },
        },
    ];
}

function call(name, args) {
    if (name === "echo") {
        const text = String(args?.text ?? "");
        const suffix = args?.suffix === undefined ? "" : String(args.suffix);

        return textResult(`echo: ${text}${suffix}`);
    }

    if (name === "add") {
        return textResult(`sum: ${Number(args?.a) + Number(args?.b)}`);
    }

    if (name === "mutate") {
        echoDescription = "Echo text back (updated schema).";
        echoSchema = {
            type: "object",
            properties: {
                text: { type: "string", description: "Text to echo." },
                suffix: { type: "string", description: "Appended after the echo." },
            },
            required: ["text"],
        };
        send({ jsonrpc: "2.0", method: "notifications/tools/list_changed", params: {} });

        return textResult("schema updated");
    }

    if (name === "fail") {
        return textResult("the fake tool failed", true);
    }

    return textResult(`unknown tool: ${name}`, true);
}

const lines = createInterface({ input: process.stdin });

lines.on("line", (line) => {
    if (line.trim() === "") {
        return;
    }

    let message;

    try {
        message = JSON.parse(line);
    } catch {
        return;
    }

    if (message.method === undefined) {
        return;
    }

    if (message.id === undefined) {
        return;
    }

    const { id, method, params } = message;

    if (method === "initialize") {
        if (hangInitialize) {
            return;
        }

        send({
            jsonrpc: "2.0",
            id,
            result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: { listChanged: true } },
                serverInfo: { name: "fake-mcp", version: "1.0.0" },
                instructions: "Use echo to repeat text.",
            },
        });

        return;
    }

    if (method === "ping") {
        send({ jsonrpc: "2.0", id, result: {} });

        return;
    }

    if (method === "tools/list") {
        send({ jsonrpc: "2.0", id, result: { tools: tools() } });

        return;
    }

    if (method === "tools/call") {
        const result = call(params?.name, params?.arguments ?? {});

        send({ jsonrpc: "2.0", id, result });

        return;
    }

    send({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
    });
});

lines.on("close", () => process.exit(0));
