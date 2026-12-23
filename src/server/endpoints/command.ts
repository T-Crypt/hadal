/**
 * Run a command for an endpoint secret or a read-only status adapter. Standard output is captured up to a bound;
 * standard error is discarded. Callers get a code and flags, never a raw child error that could quote arguments.
 */
import { spawn } from "node:child_process";

export interface CommandOutput {
    stdout: string;
    code: number | null;
    timedOut: boolean;
    overflow: boolean;
    /** The child could not start or failed at the operating system level. */
    spawnError?: "failed";
}

export type CommandRunner = (
    command: string,
    options: { timeoutMs: number; maxBytes: number },
) => Promise<CommandOutput>;

export type ProcessRunner = (
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBytes: number },
) => Promise<CommandOutput>;

/** Run a shell command string (`berth key`) with a timeout and output cap. */
export function runShellCommand(
    command: string,
    options: { timeoutMs: number; maxBytes: number },
): Promise<CommandOutput> {
    return runSpawn(command, [], options, true);
}

/** Run a binary with argv, without a shell (`berth status --format json`). */
export function runProcess(
    binary: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBytes: number },
): Promise<CommandOutput> {
    return runSpawn(binary, args, options, false);
}

function runSpawn(
    command: string,
    args: readonly string[],
    options: { timeoutMs: number; maxBytes: number },
    shell: boolean,
): Promise<CommandOutput> {
    return new Promise((resolve) => {
        let child: ReturnType<typeof spawn>;

        try {
            child = spawn(command, [...args], {
                shell,
                windowsHide: true,
                detached: process.platform !== "win32",
                stdio: ["ignore", "pipe", "ignore"],
            });
        } catch {
            resolve({
                stdout: "",
                code: null,
                timedOut: false,
                overflow: false,
                spawnError: "failed",
            });

            return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        let timedOut = false;
        let overflow = false;
        let spawnError: CommandOutput["spawnError"];
        let timer: NodeJS.Timeout | undefined;

        const finish = (code: number | null) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(timer);
            child.stdout?.destroy();

            resolve({
                stdout: Buffer.concat(chunks).toString("utf8"),
                code,
                timedOut,
                overflow,
                ...(spawnError === undefined ? {} : { spawnError }),
            });
        };

        const kill = () => {
            try {
                if (process.platform !== "win32" && child.pid !== undefined) {
                    process.kill(-child.pid, "SIGKILL");
                } else {
                    child.kill("SIGKILL");
                }
            } catch {
                try {
                    child.kill("SIGKILL");
                } catch {
                    // Already gone.
                }
            }
        };

        timer = setTimeout(
            () => {
                timedOut = true;
                kill();
                finish(null);
            },
            Math.max(1, options.timeoutMs),
        );
        timer.unref();

        child.stdout?.on("data", (chunk: Buffer) => {
            if (settled || overflow || timedOut) {
                return;
            }

            size += chunk.length;

            if (size > options.maxBytes) {
                overflow = true;
                kill();
                finish(null);

                return;
            }

            chunks.push(chunk);
        });
        child.on("error", () => {
            spawnError = "failed";
            finish(null);
        });
        child.on("close", (code) => finish(code));
        child.unref();
    });
}
