/**
 * `hadal acp`: one ACP agent over stdio JSON-RPC. Editors such as Zed, JetBrains and Neovim launch this command;
 * stdout carries only protocol messages, and diagnostics go to stderr. It uses the same HADAL server that `hadal cli`
 * does, starting a local one when none answers (unless `--no-start`), and each ACP session is an ordinary durable
 * HADAL session in the folder the editor gives it.
 */
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { loadConfig, loadSession, ownerTokenFromDisk } from "../cli/client.ts";
import { type Attached, reachServer, stopServer } from "../cli/server.ts";
import { resolveDataDir } from "../server/env.ts";
import { AcpAgent } from "./agent.ts";
import { HadalClient } from "./hadal.ts";
import { JsonRpcConnection } from "./jsonrpc.ts";

const HELP = `hadal acp: serve HADAL as an Agent Client Protocol (ACP) v1 agent on stdio.

Editors (Zed, JetBrains, Neovim) launch it and speak newline-delimited JSON-RPC on stdin/stdout;
stdout carries only protocol messages, and logs go to stderr. Each ACP session is an ordinary
HADAL session in the editor's folder, visible in the browser at /s/<id>.

Usage: hadal acp [options]

  --server URL    Where the HADAL server is (default http://127.0.0.1:8787)
  --data DIR      The data folder (default ~/.hadal, the same as HADAL_DIR)
  --token TOKEN   The owner token or a browser sign-in token (default: this data folder's owner token)
  --cwd DIR       Folder for a server this command starts (default: the current folder)
  --no-start      Do not start a server when none answers
  --leave         Leave a server this command started running when it exits
  -h, --help      This help (written to stderr so stdout stays the protocol stream)

It runs as the local server owner by default. A custom client --token from --token or HADAL_TOKEN is
never written to disk or printed. Desktop editors and the terminal pipe one user's messages, so run
it locally; do not expose the protocol stream to another machine or an untrusted process.`;

interface Args {
    token: string | undefined;
    server: string | undefined;
    data: string | undefined;
    cwd: string;
    start: boolean;
    leave: boolean;
    help: boolean;
}

function fail(message: string): never {
    console.error(message);
    process.exit(2);
}

function parseArgs(argv: string[]): Args {
    const args: Args = {
        token: undefined,
        server: undefined,
        data: undefined,
        cwd: process.cwd(),
        start: true,
        leave: false,
        help: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;

        const value = () => {
            const next = argv[++index];

            if (next === undefined) {
                fail(`${arg} needs a value\n\n${HELP}`);
            }

            return next!;
        };

        if (arg === "--token") {
            args.token = value();
        } else if (arg === "--server") {
            args.server = value();
        } else if (arg === "--data") {
            args.data = value();
        } else if (arg === "--cwd") {
            args.cwd = resolve(value());
        } else if (arg === "--no-start") {
            args.start = false;
        } else if (arg === "--leave") {
            args.leave = true;
        } else if (arg === "--help" || arg === "-h") {
            args.help = true;
        } else {
            fail(`Unknown argument: ${arg}\n\n${HELP}`);
        }
    }

    return args;
}

const rawArgv = process.argv.slice(2);
const argv = rawArgv[0] === "acp" ? rawArgv.slice(1) : rawArgv;
const args = parseArgs(argv);

if (args.help) {
    console.error(HELP);
    process.exit(0);
}

if (args.data !== undefined) {
    process.env.HADAL_DIR = resolve(args.data);
}

const config = loadConfig();
const serverUrl = (args.server ?? config.serverUrl ?? "http://127.0.0.1:8787").replace(/\/$/, "");
let attached: Attached = { started: false };

try {
    attached = await reachServer({
        url: serverUrl,
        data: resolveDataDir(),
        cwd: args.cwd,
        start: args.start,
        log: (text) => console.error(`  ${text}`),
    });
} catch (error) {
    console.error(`  ${(error as Error).message}`);
    process.exit(1);
}

const token = args.token ?? process.env.HADAL_TOKEN ?? loadSession()?.token ?? ownerTokenFromDisk();

if (token === undefined || token === "") {
    console.error("No token. Run this on the server's machine, set HADAL_TOKEN, or pass --token.");
    await stopStarted();
    process.exit(1);
}

const log = (line: string): void => {
    console.error(`  ${line}`);
};

const client = new HadalClient({ url: serverUrl, token, log });

try {
    await client.me();
} catch (error) {
    console.error(`  ${(error as Error).message}`);
    console.error("  Run this on the server's machine, or pass a valid --token.");
    await stopStarted();
    process.exit(1);
}

async function stopStarted(): Promise<void> {
    if (attached.started && !args.leave) {
        try {
            await stopServer(attached);
        } catch (error) {
            console.error(`  could not stop the started server: ${(error as Error).message}`);
        }
    }
}

let connection: JsonRpcConnection;
let agent: AcpAgent;
let stopping = false;
let outputClosed = false;

const write = (text: string): void => {
    if (outputClosed) {
        return;
    }

    process.stdout.write(text);
};

connection = new JsonRpcConnection(
    {
        request: (method, params, id) => agent.request(method, params, id),
        notification: (method, params) => agent.notification(method, params),
        log,
    },
    write,
);
agent = new AcpAgent({ client, peer: connection, log });

const lines = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
    terminal: false,
});

async function drainOutput(): Promise<void> {
    if (process.stdout.destroyed || process.stdout.writableEnded) {
        return;
    }

    if (process.stdout.writableLength === 0) {
        return;
    }

    await new Promise<void>((done) => {
        let settled = false;

        const finish = (): void => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            done();
        };

        const timer = setTimeout(finish, 500);

        timer.unref();
        process.stdout.write("", finish);
    });
}

async function shutdown(code: number): Promise<void> {
    if (stopping) {
        return;
    }

    stopping = true;
    lines.close();
    connection.close("Input closed");

    try {
        await agent.dispose();
    } catch (error) {
        log(`cleanup failed: ${(error as Error).message}`);
    }

    await stopStarted();
    await drainOutput();
    process.exit(code);
}

lines.on("line", (line) => {
    if (!stopping) {
        connection.receive(line);
    }
});
lines.on("close", () => {
    void shutdown(0);
});
process.stdin.on("error", () => {
    void shutdown(0);
});
process.stdout.on("error", () => {
    outputClosed = true;
    void shutdown(0);
});

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(signal, () => {
        void shutdown(130);
    });
}
