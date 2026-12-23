/** The launcher's command line: its options, from arguments and the environment, and its help. */
import { resolve } from "node:path";
import { parseSocketPath, socketArgument } from "../server/socket-path.ts";
import { ACCESS_MODES, type AccessMode, isAccessMode } from "./access.ts";
import { restoreTerminal } from "./term.ts";
import { env, resolveDataDir } from "../server/env.ts";

const HELP = `HADAL: a self-hosted agent harness, built for local models.

Usage: hadal [options]
       hadal cli [options]         work in a session from this terminal (hadal cli --help)
       hadal run -p "text"         send one message, wait for the run, and exit
       hadal acp [options]         serve the Agent Client Protocol for editors (hadal acp --help)
       hadal conformance [options] score a served model's tool calls (hadal conformance --help)
       hadal harness <command>     canonical harness config: init, import, show, validate, export
       hadal serve                 run the server without the app (the same as hadal)

  -a, --access MODE   How other devices reach this server:
                        local            this device only
                        lan              devices on the same network (http)
                        cloudflare       anywhere, through a Cloudflare quick tunnel (https)
                        tailscale        devices on your tailnet
                        tailscale-serve  your tailnet over https (tailscale 1.52+, tailscale serve)
                      Without it, a menu asks (in a terminal) or the last choice is used.
  -y, --yes           Use the last choice without asking
  -p, --port N        Port (default 8787)
      --cwd DIR       Folder for new sessions (default: the current folder)
      --data DIR      Data folder (default ~/.hadal)
      --host HOST     Listen on this address instead of choosing an access mode; it overrides the
                      address a named mode would pick, except with --access tailscale-serve, which
                      always listens on 127.0.0.1
      --socket PATH   Listen on this Unix socket, for a reverse proxy on this machine, instead of an
                      address and an access mode. Its folder must be owned by you or root and writable
                      by no one else (see Remote access in docs/running.md)
      --rotate-token  Replace the owner sign-in link, signing out the devices that used it
  -h, --help          Show this help

Environment: HADAL_ACCESS, HADAL_PORT, HADAL_DIR, HADAL_HOST, HADAL_SOCKET, HADAL_GUARD=off
(the older PI_POCKET_ names still work as deprecated aliases)`;

export interface Options {
    access: AccessMode | undefined;
    yes: boolean;
    host: string | undefined;
    port: number;
    /** A Unix socket to listen on instead of host and port; no access mode applies. */
    socket: string | undefined;
    cwd: string;
    data: string;
    rotateToken: boolean;
}

export function parseArgs(argv: string[]): Options {
    const envAccess = env("ACCESS");
    const options: Options = {
        access: isAccessMode(envAccess) ? envAccess : undefined,
        yes: false,
        host: env("HOST") || undefined,
        port: Number(env("PORT") ?? 8787),
        socket: env("SOCKET"),
        cwd: process.cwd(),
        data: resolve(resolveDataDir()),
        rotateToken: false,
    };
    /** Flags that choose a TCP address or an access mode, which a Unix socket replaces. */
    const tcpFlags: string[] = [];

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;

        const value = () => {
            const next = argv[++index];

            if (next === undefined) {
                fail(`${arg} needs a value`);
            }

            return next!;
        };

        if (arg === "--access" || arg === "-a") {
            const mode = value();

            if (!isAccessMode(mode)) {
                fail(`--access must be one of: ${ACCESS_MODES.join(", ")}`);
            }

            options.access = mode as AccessMode;
            tcpFlags.push(arg);
        } else if (arg === "--yes" || arg === "-y") {
            options.yes = true;
        } else if (arg === "--host") {
            options.host = value();
            tcpFlags.push(arg);
        } else if (arg === "--port" || arg === "-p") {
            options.port = Number(value());
            tcpFlags.push(arg);
        } else if (arg === "--socket") {
            try {
                options.socket = socketArgument(value());
            } catch (error) {
                fail((error as Error).message);
            }
        } else if (arg === "--cwd") {
            options.cwd = resolve(value());
        } else if (arg === "--data") {
            options.data = resolve(value());
        } else if (arg === "--rotate-token") {
            options.rotateToken = true;
        } else if (arg === "--help" || arg === "-h") {
            console.log(HELP);
            process.exit(0);
        } else {
            fail(`Unknown argument: ${arg}\n\n${HELP}`);
        }
    }

    try {
        options.socket = parseSocketPath(options.socket);
    } catch (error) {
        fail((error as Error).message);
    }

    if (options.socket !== undefined && tcpFlags.length > 0) {
        fail(`--socket cannot be combined with ${tcpFlags[0]}`);
    }

    if (
        options.socket === undefined &&
        (!Number.isInteger(options.port) || options.port <= 0 || options.port > 65535)
    ) {
        fail("--port must be a port number");
    }

    return options;
}

export function fail(message: string): never {
    restoreTerminal();
    console.error(message);
    process.exit(1);
}
