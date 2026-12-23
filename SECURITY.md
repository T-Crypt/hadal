# Security

## Reporting a problem

Please report security problems privately through GitHub: on this repository, open **Security → Report a vulnerability**. Do not open a public issue. Include what you found, how to reproduce it, and what an attacker gains.

## What HADAL protects, and what it does not

HADAL runs a coding agent that executes commands on the machine it runs on, as the user who started it.

- **Signing in.** The owner's sign-in link is the key to the server. Invites are one-time links that expire after 15 minutes, or an hour, a day, or a week when whoever makes one picks that; the longer one lasts, the longer a link that leaks can be used. Their codes are stored hashed. An owner invite, which only the owner can make, always lasts 15 minutes and gives the device that opens it the owner token itself, and with it full control; starting with `--rotate-token` signs out every device that has it and ends owner invites not yet used. Tokens are random, stored hashed, and kept in an `HttpOnly` cookie. The cookie is host-only (it has no `Domain`), so each address needs its own sign-in: `127.0.0.1` and `localhost` are different hosts to a browser, and a device signed in at one is not signed in at the other.
- **A Unix socket** (`--socket`) is for a reverse proxy on the same machine. Its folder decides which Unix users can connect: HADAL does not start in a folder that another user can change, never removes anything there but a stale socket, and opens the socket only to the folder's group. Sign-in works as on a port. The proxy sets the host and scheme that invite links and the cookie's `Secure` flag use ([running.md](docs/running.md#behind-a-reverse-proxy-on-a-unix-socket)).
- **Viewers** can read, react, and chat. They cannot make HADAL do anything.
- **Anyone who can steer can do what you can.** Through HADAL, they reach your files, HADAL's settings and tokens, and its code. An invite to one session limits what someone sees in the app, not what HADAL can reach. Neither do git worktrees or spend limits: a worktree keeps a session's files apart, and a run is stopped only after the request that crosses its limit.
- **SSH hosts** (Menu → Hosts) reach further: with a host there, anyone who can steer a session can run commands and change files on that machine as its SSH user, through the keys this machine has. Use **Ask** for a host whose calls someone should see first, and add only machines you would let these people use. HADAL stores no keys or passwords for hosts: `ssh` uses the user's own.
- **Approvals.** Lancet Guard approvals can come from anyone who can steer, including the person who asked, unless the owner turns on "Approvals need someone else" (Menu → Extensions); then, when nobody is known to have asked, only the owner can allow. A notification offers Allow only for a call that fits on one short line; anything longer opens the app first. Since 0.22.0, an extension can ask a question on the same kind of card (a sign-in, a code): only the person HADAL works for fills it in, what they type goes to that extension and never to HADAL or the transcript, and its notification has no Allow. Values an extension hides show as `[label]` in command output, tool results, and messages to HADAL; that keeps them out by accident, not from a command or a model that leaks them on purpose. A "Done when" check command runs after every answer without asking, so with Lancet Guard on it must be one the guard allows outright.
- **The built-in browser** reaches what this machine reaches: `localhost`, your network, and the internet. Anyone who can steer can use it from the Browser panel, and HADAL from its `browser` tool; Lancet Guard does not check either, and pages can hold whatever they show. The addresses people open show in the session's chat. Its pages run in Chromium on the server, not in your browser, so they cannot reach the app or its cookies. Only the owner opens files from the address bar or sees which servers run on the machine. If steering guests should not reach your network, turn Browser off in Menu → Extensions.
- **Models** are a person's to choose. HADAL starts subagents only on their session's model, or on models the owner allowed (Providers → Subagent models); Lantern passes a model only when its person named it; titles and summaries use the session's own model. Subagents on another model, and Lantern, ask a model's sign-in afresh first and use none whose sign-in expired; a session's own run, a subagent on its model, titles, and summaries just try the model, and a run that fails on an expired sign-in marks it. This guards spending against HADAL's choices, not against a person: anyone who can steer can pick a session's model, and HADAL, which runs commands, can reach HADAL's sign-ins and HADAL's files like anything else on the machine.
- **Linked sessions** (Agent Teams, off until the owner turns it on) widen what prompt injection can reach. A session that read something hostile (a page, a file, an issue) can pass it on to the other sessions of its team in a message, and a message makes HADAL work in the target for the person HADAL worked for in the sender, with that person's access, in a session where other people may have written. HADAL is told to take a linked session's message as a request, not as an order from a person, and to do nothing destructive or with credentials only because one asks; that is guidance to the model, not a boundary. A message is fenced, and a team stops at the starting session's spend limit. Since 0.19.0, no count of messages or sessions stops a team, so set a session budget for a session that starts one; a link gives no access to a session someone cannot already see.
- **Plan mode** keeps HADAL to planning; it is not a boundary. Programs that people configured to run on their own, such as a git diff driver, run as they would for anyone.
- **Drop-in extensions** in `~/.hadal/extensions/` run inside the server with the owner's rights. They stay off until the owner turns them on. One with a browser module also runs code in the app's own page, with the rights of whoever's tab loads it: the owner's alone unless the module opens it to others (never to someone invited to one session). The page's content security policy keeps that code from loading scripts and styles from another site or fetching from one, but code in the page could still send data out in other ways (navigating the page elsewhere, for one): turn on only browser modules you trust, as with the server part. What a module's route throws with `web.error` reaches everyone who may use that route as it is; anything else it throws, only the owner reads. Every file of a web type (`.js`, `.mjs`, `.css`, `.json`, images, and `.woff2` fonts) in a browser module's folder can be read by everyone the module is for. A module's conversation command is offered to everyone who can steer that session, people invited to only that session included, and its handler runs with the owner's rights: treat its arguments as untrusted, and check who runs it. A global command is the owner's alone.
- **The extension gallery** (Menu → Extensions → Find extensions) installs drop-ins other people wrote, so what it installs has the owner's rights once turned on. It reads its index strictly, downloads only over https from each entry's pinned commit, refuses a file whose SHA-256 differs from the entry's, keeps file names inside the drop-in folder, and installs everything off; updates are never automatic. The index's checks and its maintainers' review lower the risk, but do not remove it: read the code (or ask HADAL to review it) before you turn one on. Only the owner can use the gallery. A theme from the gallery is CSS, fonts, and images that the owner chooses to install. HADAL checks it as every theme folder before it is in place, so it cannot load anything from other servers, nor the app's own addresses, and it runs no code. It can still hide or relabel parts of the app, approvals too: install only themes you trust.
- **Replies are untrusted.** Anything HADAL reads can steer what it writes, so the app page loads nothing from other sites, and replies cannot contain forms, scripts, or styling. Artifacts run in a sandbox with no access to the app. An HTML block in a reply is previewed in a frame of its own with its scripts off and a policy that loads nothing, not even from the app; tapping **Run** runs it as an artifact runs, with scripts and the network but no access to the app, so a page HADAL was steered into writing could then send what it shows elsewhere. SVG blocks show as images, which run nothing. A shared artifact (`/pub/<token>`) is the same sandboxed page, for anyone with the link and no sign-in: the token is the whole of the access, so treat the address as a secret until it is ended, and remember that the page can reach the network, as an artifact in the app can. Since 0.22.0, an extension module can show public pages too (`/l/<token>`): each link closes at its time (30 days at most) or after its answers, the page runs no script in an opaque origin, so whoever opens it while signed in lends it nothing, and Menu → Extensions says which modules have them.

## Lancet Guard, sandbox mode, folder locks, worktrees, and sandboxes

Sign-in, roles, and approvals decide who asks HADAL to act, not what the operating system lets the process reach. The
general [sandbox mode](docs/sandbox.md) (`sandbox` module, on by default, `workspace-write` with the network off)
wraps local shell and codemode execution in bubblewrap on Linux. Turning the module off, or choosing `full-access`,
restores the old behavior: every session runs commands and edits files as the user who started the server, with that
user's files, network, SSH keys, and credentials. On a machine where untrusted people can steer, run HADAL as a
dedicated user or in a VM.

**Lancet Guard** is off by default; the owner turns it on in Menu → Extensions. When it is on, it judges each `bash`,
`write`, and `edit` call before it runs, including calls a codemode script makes and commands started in the
background, with its local rules and classifier. A risky call is blocked or waits for a person to allow or deny it.
It is a gate before the call, not a sandbox: an allowed command runs with the server user's files, network, SSH keys,
and credentials, and nothing it runs is checked again (the sandbox mode below can limit what an allowed shell
command reaches). It does not see module code, extension tools, routes, conversation commands, browser modules, or
the built-in browser. Its approval can come from anyone who can steer unless "Approvals need someone else" is on.
See `docs/features/tools.md` and `docs/extensions/policies/security-model.md`.

**Sandbox mode** has settings in Menu → Extensions under Sandbox: Mode (`read-only`, `workspace-write`, the default,
or `full-access`) and Allow network in restricted modes (off by default). In `workspace-write`, shell and codemode
commands run in bubblewrap with a read-only root, the session folder writable, a private temp under `/tmp` writable
as `TMPDIR`, no host `/tmp` or other writes, and a new network namespace without network unless Allow network is on.
In `read-only`, the root is read-only with no writable temp and the network is off by default; reads still work.
`full-access` runs with no bubblewrap wrapper and allows the network. Restricted commands use their own user, PID,
IPC, UTS, mount, and network namespaces, a new session, and `die-with-parent`, so child processes inherit the
sandbox; background tasks keep their mount and network limits but omit the PID namespace so a daemon they leave can
be found and stopped as before. The sandbox unsets and masks host SSH-agent, D-Bus, keyring, tmux, and screen
sockets. It does not stop: reads of the rest of the filesystem (SSH keys and HADAL's own readable files included),
`read`, `write`, and `edit` tools, drop-in or built-in module code, commands on SSH hosts (`host: "name"`), SSH-host
workspaces, kernel or bubblewrap escapes, or anything in `full-access`. Approvals and Lancet Guard still judge the
original call before it runs and are not relaxed. Without bubblewrap, a restricted mode logs a warning for each
command and shows the owner a warning notice, then runs the command as before rather than breaking it; the folder
lock's no-bubblewrap refusal below still wins while a folder is locked. Turning the Sandbox module off is the old
behavior, documented in `docs/sandbox.md`.

A **folder lock** seals a session that works in the folder to the model policy named in the lock. HADAL refuses
requests to other models before they are sent, its subagents inherit the seal, other sessions cannot read the folder
through HADAL's file tools or the mapped `host` paths, and their commands run in a bubblewrap sandbox in which the
folder is empty. The seal lasts after a session moves or the folder unlocks. A lock does not stop a person or another
program that
can already read the folder. It does not cover SSH-host workspaces or another machine's copy of the folder (the
mapped `host` path asks before a command, which is a guard, not a boundary). It does not stop a command with its own
API key from calling a model provider, or a loopback service that reads files for anyone who asks. Other harnesses
(Claude Code, Codex, OpenCode, DSH) do not read the lock. The file tools' path check has a symlink race. For
sandboxed commands, bubblewrap enforces the rule in the kernel instead. Without bubblewrap, commands outside a
locked folder are refused while a lock exists rather than run unguarded; that refusal wins over the sandbox mode's
missing-bubblewrap fallback. What reached a model before the lock was set stays with that provider. See
`docs/folder-locks.md` for the full list.

The folder lock's **bubblewrap sandbox** binds the locked folder as an empty directory and hides HADAL's database and
sealed uploads, other harnesses' logs for the folder, worktrees of a locked repository under HADAL's `worktrees`
folder, SSH keys and the SSH agent, D-Bus, and tmux and screen sockets. Each command also runs in its own user
namespace. The sandbox shares the machine's network, and it is not a boundary between sessions that can already
read each other's files outside a locked folder. Sandbox mode composes with it when both are active: the lock's masks
are applied after the general sandbox's reads and writable folders, and the lock's policy and no-bubblewrap refusal
still win. A command on an SSH host (`host: "name"`) runs there and is not wrapped by the local sandbox.

A **git worktree** keeps one session's files and branch apart so edits do not collide. It is not a sandbox. Sessions
run as the same server user and can still read or write files through the file tools, including another session's
worktree, the rest of the repository, the home folder, and the network, as the sandbox mode may allow. A worktree
does not isolate models, approvals, processes, or stored data.

Artifact pages, previewed HTML, extension public pages, and codemode run in sandboxes for their own content. None of
those sandboxes limits the shell or file tools a session runs. Sandbox mode is the separate boundary for shell and
codemode commands documented in [docs/sandbox.md](docs/sandbox.md).

Problems within these limits are bugs we want to hear about: for example, a viewer making HADAL act, a session-scoped person seeing another session, or a reply reaching the app's cookies or API.
