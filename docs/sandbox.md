# Sandbox mode

HADAL can run local shell and codemode commands inside [bubblewrap](https://github.com/containers/bubblewrap)
on Linux. The owner chooses the mode in **Menu → Extensions → Sandbox**. The module is on by default, with
**workspace-write** and the network off.

## Settings

The built-in `sandbox` module declares two settings:

| Setting           | Values                                        | Default           | Meaning                                                                                  |
| ----------------- | --------------------------------------------- | ----------------- | ---------------------------------------------------------------------------------------- |
| **Mode**          | `read-only`, `workspace-write`, `full-access` | `workspace-write` | How much of the filesystem shell and codemode commands may change.                       |
| **Allow network** | on, off                                       | off               | Whether `read-only` and `workspace-write` can use the network. `full-access` always can. |

Turning the module off in **Menu → Extensions** restores the previous behavior: no bubblewrap, writes and network
allowed, with no warning.

## What each mode allows

- **`workspace-write` (default)** makes the session's working folder writable and mounts a private empty tmpfs as
  the command's temp directory (`TMPDIR`, `TMP`, and `TEMP` point to `/tmp/hadal-sandbox-<random>`); `/dev/shm` is a
  private tmpfs too. The rest of the filesystem, including `/tmp` itself and `/var/tmp`, is readable but read-only.
  Writes outside the folder or its private temp fail with the kernel's `Read-only file system` message. The network
  is off unless **Allow network** is on.
- **`read-only`** makes the whole filesystem readable and read-only, with no writable temp directory and an empty
  read-only `/dev/shm`. Writes fail with `Read-only file system`. The network is off unless **Allow network** is on.
  `$TMPDIR` is not changed.
- **`full-access`** runs commands as before: no bubblewrap wrapper, writes anywhere the server's user can write, and
  the network allowed. **Allow network** does not apply.

These limits cover local shell execution: the `bash` tool, `!` and `!!` commands, **Done when** checks, background
tasks, and codemode scripts that call tools that run shell commands. The sandbox policy is read at each command, so a
setting change applies to the next call.

## What bubblewrap does

Restricted modes run one bubblewrap process per command:

- **Namespaces and lifetime:** `--unshare-user`, `--unshare-pid`, `--unshare-ipc`, `--unshare-uts`,
  `--unshare-cgroup-try`, `--new-session`, `--die-with-parent`, and `--unshare-net` unless the network is allowed.
  `--proc /proc` mounts a PID namespace's procfs. Child processes inherit the namespaces and mounts.
- **Filesystem:** `--ro-bind / /` mounts the host read-only. In workspace-write, `--bind <workspace> <workspace>`
  mounts the session folder writable, and `--tmpfs <private-temp>` mounts the private temp with `--setenv` for
  `TMPDIR`, `TMP`, and `TEMP`. `--dev /dev` gives private device nodes; workspace-write has a private writable
  `/dev/shm`, and read-only mode binds an empty read-only directory over `/dev/shm`.
- **Host daemons:** `SSH_AUTH_SOCK`, `SSH_AGENT_PID`, `DBUS_SESSION_BUS_ADDRESS`, `DBUS_STARTER_ADDRESS`,
  `DBUS_STARTER_BUS_TYPE`, `XDG_RUNTIME_DIR`, `TMUX`, `TMUX_PANE`, `GPG_AGENT_INFO`, and `SESSION_MANAGER` are
  unset. Existing runtime folders and socket paths named by the environment are masked read-only or with `/dev/null`,
  so commands cannot reach the host's D-Bus, keyring, tmux, screen, or SSH agent sockets.
- **Background tasks:** detached background tasks use the same namespaces except the PID namespace and
  `--new-session` are skipped so a daemon a task leaves behind still runs and can be found and stopped across a
  restart. Their log folder in the data folder stays writable; the session folder and private temp follow the mode.

## Hosts and folder locks

- **SSH hosts (`host: "name"`)** run on another machine through that host's environment, not this machine's local
  sandbox. Folder-lock rules for a remote copy still apply; the local sandbox neither weakens nor replaces them.
- **Folder locks compose with the sandbox.** Locked folders and the lock's other masks are applied after the general
  sandbox's read-only root and writable folder, so a hidden folder stays hidden and empty. A session working in a
  locked folder keeps the lock file read-only. In read-only mode the lock's masks are read-only too.
- **The folder lock's policy wins.** A command the lock refuses is still refused. Without bubblewrap, a session
  outside a locked folder still gets the lock's `shell_unavailable` refusal rather than the general sandbox's
  fallback run.
- **SSH-host workspaces** (`ssh://…`) and other workspace-provider environments are not local environments and are
  not wrapped by the local sandbox.

## When bubblewrap is missing

If `bwrap` is not installed, a restricted mode logs a warning for each command and shows a warning notice to the
owner's tabs (once per settings change). The command runs without the sandbox, as before, rather than breaking every
command. `full-access` and turning the module off need no bubblewrap and show no warning.

## What it does not cover

- **Reads stay open.** Restricted modes still let commands read the rest of the filesystem (including home folders,
  SSH keys, and HADAL's own files if the server user can read them). Only writes and the network are restricted.
- **File tools and extension code are not bubbled.** `read`, `write`, and `edit` use HADAL's own environment, not
  the shell sandbox. Folder locks guard those tools. Drop-in and built-in module code runs in the server process
  with the owner's rights.
- **Approvals are unchanged.** Lancet Guard and approvals still judge each `bash`, `write`, `edit`, and background
  call before it runs, including codemode's nested calls. The sandbox is applied after an allowed call; an approval
  does not widen the mode and the mode does not skip an approval.
- **`full-access` is not a sandbox.** It preserves the old behavior, with writes anywhere and network access.
- **Kernel and bubblewrap escapes** are out of scope. The sandbox relies on Linux user namespaces and bubblewrap. It
  does not defend against a kernel bug, a compromised bubblewrap binary, or the server user's own ability to modify
  HADAL's code or data files.
- **Other people who can steer** use the same server mode. The sandbox limits commands, not which sessions or
  people may steer, and it is not a boundary between sessions that can already read each other's files.

Code: `src/server/sandbox.ts` and `src/server/extensions/sandbox.ts`. Tests: `test/sandbox.test.ts` and
`test/folder-lock.test.ts`.
