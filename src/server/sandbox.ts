/**
 * General OS sandbox for local shell and codemode commands, on Linux with bubblewrap. The owner picks a mode in
 * Menu -> Extensions (the `sandbox` module): `read-only`, `workspace-write` (the default), or `full-access`. Restricted
 * modes run commands inside bubblewrap with the network off by default, a read-only root, and only the session folder
 * (workspace-write) and a private temp writable. Full access, or turning the module off, runs commands as before with
 * no bubblewrap. Without bubblewrap a restricted mode warns in the log and the owner's notices, and runs the command
 * anyway rather than break every command.
 */
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";

/** The three settings of the sandbox module. */
export type SandboxMode = "read-only" | "workspace-write" | "full-access";

export interface SandboxSettings {
    mode: SandboxMode;
    /** Allow the network in restricted modes; off by default. */
    network: boolean;
}

export interface SandboxPolicy {
    mode: "read-only" | "workspace-write";
    network: boolean;
}

export const DEFAULT_SANDBOX_SETTINGS: Readonly<SandboxSettings> = {
    mode: "workspace-write",
    network: false,
};

/** Variables that would reach the host's SSH, D-Bus, keyring, or tmux daemons. */
const UNSET_ENV = [
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "DBUS_SESSION_BUS_ADDRESS",
    "DBUS_STARTER_ADDRESS",
    "DBUS_STARTER_BUS_TYPE",
    "XDG_RUNTIME_DIR",
    "TMUX",
    "TMUX_PANE",
    "GPG_AGENT_INFO",
    "SESSION_MANAGER",
];

/** What a restricted shell command needs to be wrapped: the same shape `lockEnv` and background use. */
export interface SandboxInfo {
    readonly bwrap: string | undefined;
    /** The restricted policy in force now, or undefined when the module is off or full access is chosen. */
    policy(): SandboxPolicy | undefined;
    /** Bubblewrap arguments for `policy`, before any folder-lock masks and before `--chdir` / command. */
    args(
        policy: SandboxPolicy,
        options: {
            workspace: string;
            writable?: readonly string[];
            detached?: boolean;
            pid?: boolean;
            newSession?: boolean;
        },
    ): string[];
    /** A restricted command runs without bubblewrap: warn every time, and tell the owner once per policy. */
    fallback(policy: SandboxPolicy): void;
}

/** Where bubblewrap is, or undefined. */
export function findBwrap(): string | undefined {
    for (const dir of [...(process.env.PATH ?? "").split(delimiter), "/usr/bin", "/bin"]) {
        if (dir !== "" && existsSync(join(dir, "bwrap"))) {
            return join(dir, "bwrap");
        }
    }

    return undefined;
}

/** A path as it really is when it exists, so a symlinked workspace is bound at its target. */
function canonicalPath(path: string): string {
    const resolved = resolve(path);

    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}

/** Check the mode value a setting or a caller gives. */
export function parseSandboxMode(value: unknown): SandboxMode {
    if (value === "read-only" || value === "workspace-write" || value === "full-access") {
        return value;
    }

    throw new Error("Sandbox mode is one of read-only, workspace-write, or full-access.");
}

/** The warning shown and logged when bubblewrap is not installed. */
export function missingBwrapMessage(policy: SandboxPolicy): string {
    return `Sandbox mode ${policy.mode} is on, but bubblewrap (bwrap) is not installed: commands run without the sandbox, as before. Install bubblewrap to enforce it.`;
}

/** Paths of Unix sockets named by the environment that would reach the host's agents or session bus. */
function socketPaths(): string[] {
    const paths = new Set<string>();
    const ssh = process.env.SSH_AUTH_SOCK;

    if (ssh !== undefined && ssh.startsWith("/")) {
        paths.add(ssh);
    }

    const dbus = process.env.DBUS_SESSION_BUS_ADDRESS;

    if (dbus !== undefined) {
        for (const match of dbus.matchAll(/path=([^,;]+)/g)) {
            const path = match[1];

            if (path !== undefined && path.startsWith("/")) {
                paths.add(path);
            }
        }
    }

    return [...paths];
}

/** Mask a host path from a sandbox: an empty read-only directory, or /dev/null where a socket or file was. */
function maskPath(args: string[], path: string, maskedDirs: string[]): void {
    if (!path.startsWith("/")) {
        return;
    }

    // A path inside a directory that is already masked read-only cannot be mounted over: bwrap cannot create
    // the mountpoint there. The directory mask already hides it, so skip it.
    if (maskedDirs.some((dir) => path === dir || path.startsWith(`${dir}/`))) {
        return;
    }

    let stat;

    try {
        stat = statSync(path);
    } catch {
        return;
    }

    if (stat.isDirectory()) {
        args.push("--tmpfs", path, "--remount-ro", path);
        maskedDirs.push(path);
    } else {
        args.push("--ro-bind", "/dev/null", path);
    }
}

export class Sandbox implements SandboxInfo {
    readonly #bwrap: string | undefined;
    readonly #log: (line: string) => void;
    readonly #notify: (message: string) => void;
    #active: { token: symbol; mode: SandboxMode; network: boolean } | undefined;
    /** The token whose missing-bubblewrap warning already went to the owner's notices. */
    #notified: symbol | undefined;
    #temp: string | undefined;

    constructor(
        options: {
            bwrap?: string | null;
            log?: (line: string) => void;
            notify?: (message: string) => void;
        } = {},
    ) {
        this.#bwrap = options.bwrap === null ? undefined : (options.bwrap ?? findBwrap());
        this.#log = options.log ?? (() => {});
        this.#notify = options.notify ?? (() => {});
    }

    get bwrap(): string | undefined {
        return this.#bwrap;
    }

    /**
     * Install what the sandbox module's settings say. A later call replaces an earlier registration; the returned
     * disposer clears the policy only while this registration is still the one in force, so a module reload's old
     * cleanup never clears the new version's policy.
     */
    set(settings: { mode?: unknown; network?: unknown }): () => void {
        const mode = parseSandboxMode(settings.mode ?? DEFAULT_SANDBOX_SETTINGS.mode);
        const network = settings.network === true;
        const token = Symbol("sandbox");

        this.#active = { token, mode, network };

        if (mode !== "full-access" && this.#bwrap === undefined) {
            const message = missingBwrapMessage({ mode, network });

            this.#log(message);
            this.#notify(message);
            this.#notified = token;
        }

        return () => {
            if (this.#active?.token === token) {
                this.#active = undefined;
            }
        };
    }

    /** The restricted policy now, or undefined when off or full access. */
    policy(): SandboxPolicy | undefined {
        const active = this.#active;

        if (active === undefined || active.mode === "full-access") {
            return undefined;
        }

        return { mode: active.mode, network: active.network };
    }

    fallback(policy: SandboxPolicy): void {
        const message = missingBwrapMessage(policy);
        const token = this.#active?.token;

        this.#log(message);

        if (token !== undefined && this.#notified !== token) {
            this.#notify(message);
            this.#notified = token;
        }
    }

    args(
        policy: SandboxPolicy,
        options: {
            workspace: string;
            writable?: readonly string[];
            detached?: boolean;
            pid?: boolean;
            newSession?: boolean;
        },
    ): string[] {
        const temp = this.#tempDir();
        const workspace = canonicalPath(options.workspace);
        const args = [
            "--unshare-user",
            ...(options.pid === false ? [] : ["--unshare-pid"]),
            "--unshare-ipc",
            "--unshare-uts",
            "--unshare-cgroup-try",
            ...(policy.network ? [] : ["--unshare-net"]),
            ...(options.newSession === false ? [] : ["--new-session"]),
            ...(options.detached === true ? [] : ["--die-with-parent"]),
            "--ro-bind",
            "/",
            "/",
        ];

        if (policy.mode === "workspace-write") {
            args.push("--bind", workspace, workspace);

            for (const extra of options.writable ?? []) {
                const path = canonicalPath(extra);

                if (path !== workspace) {
                    args.push("--bind", path, path);
                }
            }

            // Mounted after the workspace so a workspace of / (or /tmp) still keeps its private temp private.
            args.push(
                "--tmpfs",
                temp,
                "--setenv",
                "TMPDIR",
                temp,
                "--setenv",
                "TMP",
                temp,
                "--setenv",
                "TEMP",
                temp,
            );
        } else {
            // Read-only has no writable workspace or temp; HADAL's own background log stays writable.
            for (const extra of options.writable ?? []) {
                const path = canonicalPath(extra);

                args.push("--bind", path, path);
            }
        }

        args.push("--dev", "/dev");

        if (policy.mode === "read-only") {
            // --dev /dev would leave a writable /dev/shm; bind an empty read-only directory over it.
            args.push("--ro-bind", temp, "/dev/shm");
        }

        if (options.pid !== false) {
            args.push("--proc", "/proc");
        }

        for (const name of UNSET_ENV) {
            args.push("--unsetenv", name);
        }

        const uid = process.getuid?.() ?? userInfo().uid;
        const username = userInfo().username;

        const maskedDirs: string[] = [];

        maskPath(args, `/run/user/${uid}`, maskedDirs);
        maskPath(args, "/run/dbus/system_bus_socket", maskedDirs);
        maskPath(args, `/tmp/tmux-${uid}`, maskedDirs);
        maskPath(args, `/run/screen/S-${username}`, maskedDirs);

        for (const path of socketPaths()) {
            maskPath(args, path, maskedDirs);
        }

        return args;
    }

    /** Remove the empty mountpoint directory the private temp used. */
    close(): void {
        const temp = this.#temp;

        this.#temp = undefined;

        if (temp !== undefined) {
            try {
                rmSync(temp, { recursive: true, force: true });
            } catch {
                // An empty temp directory is harmless; the next boot or a cleanup removes it.
            }
        }
    }

    #tempDir(): string {
        this.#temp ??= mkdtempSync(join(tmpdir(), "hadal-sandbox-"));

        return this.#temp;
    }
}
