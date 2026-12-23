# ACP for editors

`hadal acp` serves HADAL as an [Agent Client Protocol](https://agentclientprotocol.com/) (ACP) v1 agent over standard
input and output. Zed, JetBrains AI Assistant, Neovim (for example CodeCompanion), and other ACP clients can launch it
as a custom agent. Each ACP session is an ordinary durable HADAL session owned by the editor's folder, so it is visible
in the browser at `/s/<id>`, can be steered or stopped there, and keeps its history across restarts.

```bash
hadal acp                     # talk ACP on stdin/stdout against the local HADAL server
hadal acp --server http://127.0.0.1:8787
hadal acp --data ~/.hadal     # same data folder and owner token as the launcher
hadal acp --no-start          # do not start a server when none answers
```

`hadal acp --help` writes its help to stderr, not stdout, because stdout is reserved for protocol messages. A bare
`hadal` still starts the launcher. The launcher's own help lists `hadal acp`.

## Protocol and capabilities

The adapter speaks stable ACP v1: newline-delimited JSON-RPC 2.0 on stdin and stdout, with diagnostics on stderr. It
never prints tokens or other secrets to stdout or stderr. stdout carries only protocol messages.

It advertises:

- `protocolVersion: 1` (a client asking for another version gets `1`, as ACP version negotiation requires).
- `agentCapabilities.loadSession: true`.
- `agentCapabilities.sessionCapabilities`: `list: {}`, `resume: {}`, `close: {}`.
- `agentCapabilities.promptCapabilities`: `image: false`, `audio: false`, `embeddedContext: false`. Baseline `text`
  and `resource_link` prompt blocks work.
- `agentCapabilities.mcpCapabilities`: `http: false`, `sse: false`.
- `authMethods: []` and `agentInfo` with HADAL's name and version.

Supported methods:

| Method             | What it does                                                                                                                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `initialize`       | Negotiates protocol version 1 and returns the capabilities above. Any request other than `initialize` before this gets `-32600`.                                  |
| `session/new`      | Creates an ordinary HADAL session in `cwd` (marked as a terminal client) and attaches its event stream. Returns `{ sessionId: "hadal-<id>" }`.                    |
| `session/prompt`   | Submits one message to that HADAL conversation and streams `session/update` notifications until the run ends, then returns a `StopReason`.                        |
| `session/cancel`   | Notification. Cancels the active prompt turn, stops the HADAL run, and answers `session/prompt` with `cancelled`.                                                 |
| `session/list`     | Lists active HADAL sessions as ACP `SessionInfo` rows, optionally filtered by an absolute `cwd`. No pagination is offered; a non-null cursor gets `-32602`.       |
| `session/load`     | Attaches an existing HADAL session by its stable `hadal-<id>` and replays its transcript as `session/update` notifications.                                       |
| `session/resume`   | Attaches an existing HADAL session without replaying history.                                                                                                     |
| `session/close`    | Cancels any active turn, detaches the stream, and forgets the session on this connection. The durable HADAL session is kept, not archived or deleted. Idempotent. |
| `authenticate`     | Refused with `-32602`: local single-user HADAL has no ACP authentication methods.                                                                                 |
| `$/cancel_request` | Cancels the matching active `session/prompt` request by JSON-RPC id, the same as `session/cancel`.                                                                |

Agent-to-client messages are `session/request_permission` requests and `session/update` notifications. Unadvertised
methods such as `session/set_mode`, `session/set_config_option`, `session/delete`, `session/set_title`, and
`session/options` return `-32601`. JSON-RPC batches return one `-32600`; parse errors return `-32700` with `id: null`;
malformed requests return `-32600`; invalid parameters return `-32602`. Unknown sessions return `-32002` with
`data.sessionId`.

Unsupported inputs are refused explicitly, never ignored:

- Any non-empty `mcpServers` list on `session/new`, `session/load`, or `session/resume` returns `-32602` naming MCP.
  Client MCP servers are not attached to HADAL sessions; configure MCP in HADAL's own `mcp` extension or
  `mcp-servers.json` instead.
- Non-empty `additionalDirectories`, non-null `systemPrompt`, and non-empty `configOptions` return `-32602`.
- Prompt blocks of type `image`, `audio`, `resource`, or any unknown type return `-32602`. `resource_link` becomes a
  text reference `[resource: <name> <uri>]` in the HADAL message. Text blocks are joined with newlines.

## Sessions, streaming and cancellation

`session/new` creates a HADAL session with its working directory set to the absolute `cwd` the editor sends. HADAL
resolves the folder on the server machine. The session uses the model HADAL would give a new session (the owner's
default, a trusted project default, the last picked model, or HADAL's global default). If HADAL has no model for new
sessions, the adapter picks the local `llama-swap` default pair the same way `hadal cli` does; if no model exists at
all, `session/new` returns `-32603` with a message to choose a model in HADAL first. There is no ACP model picker or
mode: change the model in the HADAL app or `hadal cli`, and the next prompt uses it.

Session ids are `hadal-<HADAL conversation id>`. They are stable across ACP restarts, and a session created by any
client can be loaded or resumed by another ACP client for the same server.

Each ACP session has at most one active prompt turn. A second `session/prompt` while one is running returns `-32603`
instead of interleaving two turns. Separate ACP sessions run concurrently as separate HADAL sessions and do not share
state. Sequential prompts in one ACP session continue the same durable HADAL conversation.

Streaming maps HADAL's live view to ACP updates:

- Assistant text chunks become `agent_message_chunk`.
- Thinking chunks become `agent_thought_chunk`.
- Tool calls become `tool_call` with `toolCallId`, a short `title`, programmatic `name`, mapped `kind` (`read`,
  `edit`, `delete`, `move`, `search`, `execute`, `fetch`, `think`, or `other`), `status: "pending"`, `rawInput`, and
  file `locations` where the tool works on a path.
- Running tool output and status become `tool_call_update` (`in_progress`, then `completed` or `failed`). Results
  carry text content; file diffs are not sent as ACP diff blocks.
- HADAL retries and provider limit waits keep the prompt request open.

The live streamed text and the final transcript entry are merged so chunks are not duplicated: a turn's
`agent_message_chunk` texts concatenate to the answer. User messages sent through ACP are not echoed back as
`user_message_chunk` during a live turn; `session/load` replays them.

Cancellation (`session/cancel` or `$/cancel_request`) calls HADAL's session abort route. The run stops in HADAL and the
prompt request resolves with `{ stopReason: "cancelled" }`, including when the run had partial output. If a prompt is
cancelled while an approval is pending, HADAL's abort ends the approval; the adapter treats any client permission
response other than selecting `allow` as a denial.

Stop reasons: `end_turn` for a normal answer, `max_tokens` when HADAL reports a length stop, `max_turn_requests` when
the last answer stopped on a tool round without a following answer, and `cancelled` for cancellation or an externally
aborted run. A failed HADAL run (model or provider error, faulted run) returns a JSON-RPC error `-32603` whose message
names the HADAL failure line; the ACP session remains usable for the next prompt if HADAL keeps it.

## Approvals and tool permissions

HADAL's own approvals, including approvals from Lancet Guard or an extension, arrive in the session view. An approval
without typed fields is sent to the editor as `session/request_permission`:

- `toolCall` carries the matching `toolCallId` (the model's call id when known, else the approval id), a title,
  name, kind, status `pending`, and the reason as text content.
- `options` are `allow` (`allow_once`, "Allow once") and `deny` (`reject_once`, "Deny").

Selecting `allow` posts `{ allow: true }` to HADAL's approval route. Selecting anything else, including `cancelled` or
an error response, posts `{ allow: false }`. Denied calls then block or fail through HADAL's normal guard behavior and
the denial shows in the tool call result. An approval answered in the browser first makes the ACP answer a harmless
404 from HADAL; an ACP answer after a browser answer changes nothing.

An approval with typed fields (`host.ask`, a form) cannot be shown as an ACP permission option, so the adapter skips
it for the editor, writes one line to stderr, and the person must answer that card in the HADAL browser. ACP never
fabricates form values.

## History on load

`session/load` attaches to the HADAL session, replays the current context's transcript, then returns `{}`:

- User entries replay as `user_message_chunk`.
- Assistant text replays as `agent_message_chunk`; thinking replays as `agent_thought_chunk`.
- Tool calls replay as `tool_call` and their results as `tool_call_update`.
- Assistant errors replay as an `agent_message_chunk` starting with `Error:`.

Shell commands, notes, artifacts, and other non-model transcript rows are not replayed; the full record stays in the
HADAL browser. `session/resume` attaches without any replay. Loading an already-active session on the same connection
is a no-op that returns `{}`. The `cwd` on load/resume must match the HADAL session's folder or the request returns
`-32602`.

## Requirements and setup

- Node.js 22.19 or newer and HADAL installed where the editor can run `hadal` (or use `node /path/to/hadal/bin/hadal.js acp`).
- A HADAL server reachable at `--server`, the `serverUrl` saved by `hadal cli`, or the default
  `http://127.0.0.1:8787`. When none answers and `--no-start` is not given, the adapter starts one detached the same
  way `hadal cli` does, waits up to 90 seconds, and stops it on exit unless `--leave` is given.
- The server's owner token from `config.json` in the data folder (`--data` or `HADAL_DIR`), or a token from `--token`
  or `HADAL_TOKEN`. The adapter verifies `/api/me` before accepting protocol messages.
- The editor's folder must be an absolute local path the server can open, with a model available for new sessions.
  Remote workspace URI schemes are not supported by ACP sessions.

Example Zed `settings.json`:

```json
{
    "agent_servers": {
        "HADAL": {
            "type": "custom",
            "command": "hadal",
            "args": ["acp"]
        }
    }
}
```

Zed can forward its MCP servers to external agents. If it sends any in `session/new`, HADAL returns the explicit MCP
error; configure MCP in HADAL and keep the client forwarding list empty.

Example JetBrains `~/.jetbrains/acp.json` (AI Assistant 2026.3, Settings → Tools → AI Assistant → Agents or Add
Custom Agent):

```json
{
    "default_mcp_settings": {
        "use_custom_mcp": false,
        "use_idea_mcp": false
    },
    "agent_servers": {
        "hadal": {
            "command": "hadal",
            "args": ["acp"],
            "env": {}
        }
    }
}
```

Neovim with CodeCompanion.nvim accepts a custom ACP adapter. Add one whose default command is `hadal acp` and keep
`mcpServers` empty:

```lua
require("codecompanion").setup({
  adapters = {
    acp = {
      hadal = function()
        return {
          name = "hadal",
          formatted_name = "HADAL",
          type = "acp",
          roles = { llm = "assistant", user = "user" },
          commands = { default = { "hadal", "acp" } },
          defaults = { mcpServers = {}, timeout = 20000 },
          parameters = {
            protocolVersion = 1,
            clientCapabilities = { fs = { readTextFile = true, writeTextFile = true } },
            clientInfo = { name = "CodeCompanion.nvim", version = "1.0.0" },
          },
        }
      end,
    },
  },
})
```

CodeCompanion's system prompt extension is only sent when the agent advertises `sessionCapabilities.systemPrompt`,
which HADAL does not, so sessions start without it.

## Security and locality

ACP is local: the transport is the editor process's stdin/stdout pipe, not a network listener. Run it as the same
user as the HADAL server or pass a scoped browser token. With the owner token, anyone who can launch the adapter can
drive HADAL: file edits, shell commands, and approvals follow HADAL's own rules, folder locks, sandbox, and Lancet
Guard. The editor and its ACP integration are trusted to see session text, tool outputs, and approval prompts.

The adapter keeps these boundaries:

- It reads the owner token from the same data folder as `hadal cli`, or accepts `--token`/`HADAL_TOKEN`. It does not
  write `--token` into `cli-session.json` or any other file, and it never prints the token.
- stdout contains only newline-delimited JSON-RPC; logs and errors go to stderr.
- It does not use client `fs/*` or `terminal/*` capabilities. HADAL's tools run on the server machine's folders in
  the session's workspace, not through the editor.
- Client MCP servers are refused rather than launched; HADAL's MCP configuration is the one source of MCP tools.
- Only the HTTP API the CLI already uses is called; no new server route was added.

## Disconnecting

When stdin closes, or on SIGINT, SIGTERM, or SIGHUP, the adapter stops reading, aborts any active ACP prompt turns
through HADAL's abort route, closes its event streams, and exits. Finished messages and sessions stay durable in
HADAL, and other sessions and runs are not touched. A server this command started is stopped unless `--leave` was
given. If the adapter process is killed without cleanup (SIGKILL, crash, machine loss), HADAL's durable run can keep
going on the server; the session is visible in the browser and can be stopped there. A new ACP connection can load or
resume the session.

## Exit codes

| Code | Meaning                                             |
| ---- | --------------------------------------------------- |
| 0    | stdin closed cleanly, or `--help`                   |
| 1    | no server, no token, or sign-in verification failed |
| 2    | unknown argument or missing option value            |
| 130  | SIGINT, SIGTERM, or SIGHUP                          |

## Tested and not tested

`test/acp.test.ts` runs the real `bin/hadal.js acp` process over stdin/stdout against an in-process HADAL server with a
scripted local model. It checks version negotiation and capabilities, parse/batch/method/params errors, session
creation in `cwd`, text and thinking chunks, tool call and result updates, failed runs, approval allow and deny,
cancellation stopping the HADAL run, concurrent sessions and same-session conflict, stdin-close cleanup leaving the
session durable, and `session/list`/`load`/`resume`/`close` across processes. stdout is parsed as protocol lines only,
and neither stdout nor stderr may contain the owner token.

Not tested: a real Zed, JetBrains, or Neovim client; real cloud or local model providers; the auto-start launcher path
from inside an editor; and image, audio, or MCP server support, which this adapter deliberately refuses.
