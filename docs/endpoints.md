# Endpoint registry

The endpoint registry is HADAL's lightweight layer over OpenAI-compatible model servers and gateways. It reads a
strict `<data folder>/endpoints.json`, registers each endpoint as a custom `openai-completions` provider in HADAL's
model runtime, tracks health, model discovery, load, queues, and cache affinity in memory, and exposes owner-only
status through routes and the CLI. It delegates GPU leases and engine switching to Berth where Berth is configured,
and it keeps a clean adapter boundary for ModelHelm instead of inventing an HTTP API it does not have.

## Config: `<data folder>/endpoints.json`

The file is plain JSON with no comments. A missing file means no endpoints. Any unreadable, malformed, or invalid file
is an error and leaves the registry empty until fixed. Validation is strict: unknown fields, duplicate names, bad URLs,
bad key references, forbidden header names, and out-of-range limits are refused with a field path. Error messages never
quote a configured secret or a key command.

```json
{
    "schemaVersion": 1,
    "endpoints": [
        {
            "name": "berth",
            "kind": "berth",
            "baseUrl": "http://127.0.0.1:9799/v1",
            "key": { "command": "berth key" },
            "models": ["qwen3.8-flash-next-iq2_xs"],
            "headers": { "X-Team": "lab" },
            "concurrency": 1,
            "locality": "loopback",
            "timeout": 60000,
            "health": {
                "intervalMs": 15000,
                "timeoutMs": 3000,
                "path": "/models",
                "failures": 3,
                "backoffMaxMs": 300000
            }
        }
    ]
}
```

| Field           | Required | Meaning                                                                                                                                                                                                 |
| --------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | yes      | Must be `1`.                                                                                                                                                                                            |
| `endpoints`     | yes      | At most 64 entries, each with a unique `name` (lower-case letters, digits, `.`, `_`, `-`; at most 48).                                                                                                  |
| `kind`          | no       | `"openai"` (default) or `"berth"`. A `berth` endpoint also asks the Berth CLI for read-only lease and engine status.                                                                                    |
| `baseUrl`       | yes      | An `http://` or `https://` URL without user info, query, or fragment. A trailing slash is removed. HADAL calls `<baseUrl>/models` for health and discovery and uses it as the OpenAI base URL.          |
| `key`           | yes      | `"none"`, `{ "env": "NAME" }`, `{ "command": "berth key" }`, or `{ "env": "NAME", "command": "berth key" }`. With both, a non-empty variable wins and the command runs when it is unset.                |
| `models`        | no       | Configured model ids. Discovery adds ids from `/v1/models`; the registry keeps both lists and their union.                                                                                              |
| `headers`       | no       | At most 32 static request headers. `Authorization`, `Host`, `Content-Length`, `Transfer-Encoding`, and `Connection` are refused. Use `key` for credentials.                                             |
| `concurrency`   | yes      | Whole number from 1 to 64: requests in flight on the endpoint at once.                                                                                                                                  |
| `locality`      | yes      | `"loopback"`, `"lan"`, `"tailnet"`, or `"cloud"`. HADAL reports this declared value; folder locks keep their own DNS check.                                                                             |
| `timeout`       | no       | Request timeout in milliseconds, from 100 to 600000 (default 60000). Discovery uses `min(timeout, 10000)`.                                                                                              |
| `health`        | no       | `intervalMs` (100 to 3600000, default 15000), `timeoutMs` (50 to 120000, default 3000), `path` (default `/models`), `failures` (1 to 100, default 3), `backoffMaxMs` (100 to 86400000, default 300000). |

### Keys and secrets

A key reference resolves only when a probe, discovery, or the model runtime needs it. `KeyResolver` keeps a bounded
in-memory cache (64 entries, 30 seconds), never writes a key to disk, and never includes command output or a resolved
key in an error, log line, status response, or summary. A command runs in a shell with a 5-second timeout and a 4096
byte output cap; only its trimmed single line is accepted. Errors name only the failure kind, for example "Key
environment variable NAME is not set." or "Key command failed (exit code 2)." The Berth gateway key works without
storing a secret:

```json
{
    "name": "berth",
    "kind": "berth",
    "baseUrl": "http://127.0.0.1:9799/v1",
    "key": { "command": "berth key" },
    "concurrency": 1,
    "locality": "loopback"
}
```

`berth key` prints the node key and creates it on first use, as documented by Berth. HADAL runs it at request time
and sends the result as `Authorization: Bearer <key>`. Status, list, CLI output, and provider configuration contain only
the reference, never the key. Header values are also omitted from summaries, status, and CLI output.

## Health, discovery, and state

- **States:** `healthy` (last check passed), `degraded` (not checked yet, or failed below the threshold), and
  `unavailable` (failed `health.failures` times in a row). A success returns an unavailable endpoint to `healthy`.
- **Checks:** a probe is `GET <baseUrl><health.path>` with the endpoint's key and headers, bounded by `health.timeoutMs`.
  The default path `/models` also refreshes the discovered model list from the same response. Checks run only on
  unref'd timers, on startup, or on an explicit refresh; selection, queueing, and status reads make no network calls.
- **Backoff:** after a success, the next check is `health.intervalMs` later. After failure `n` (first failure is 1),
  the delay is `min(intervalMs * 2^(n-1), backoffMaxMs)`, never below `intervalMs`. A recovered endpoint resets the
  count. All timers are cleared on reload, close, or app shutdown.
- **Discovery:** `GET <baseUrl>/models` with `min(timeout, 10000)` ms reads `data[].id`, deduplicates, and caps at 500
  ids. A failed or timed-out discovery records a safe `discoveryError` and keeps the configured models. Discovery is
  listed separately from configured models.
- **Failed endpoint removal:** reaching the failure threshold drains the endpoint's queue at once. Waiting requests
  reject internally and the registry retries them against another eligible endpoint serving the same model. Requests
  already in flight are not cancelled and keep their slot until they release it. If no endpoint can serve the request,
  it fails with an actionable reason that names the model and the unavailable endpoints or asks for a refresh.
- **Bounds:** all state is in memory. Queues cap at 512 waiting requests per endpoint, the cache-affinity map at 1000
  entries with a 30-minute TTL, and each endpoint's model list at 500 ids.

## Selection, queues, and cache affinity

For a request to `model`, candidates are endpoints that serve the model (configured or discovered) and are not
`unavailable` or excluded. They are ranked in this order:

1. `healthy` before `degraded`.
2. An endpoint with a free slot (`inFlight < concurrency`) before one that is full.
3. The session's cache-warm endpoint for that model, when one is recorded.
4. The lower projected wait estimate.
5. Locality order: `loopback`, `lan`, `tailnet`, `cloud`.
6. Endpoint name, for a deterministic tie-break.

A session's first successful acquire records `(session, model) -> endpoint`. A run therefore keeps the endpoint whose
cache it warmed between tool calls while that endpoint has room. If the warm endpoint is full and another eligible
endpoint has room, the request moves there; `moved` and `movedFrom` are set on the lease and in the selection preview,
so a move is visible. A health failure that removes the warm endpoint also moves the request.

**Queues.** Each endpoint has one concurrency limit and one queue per model. Within a model, requests are grouped by
person (the requester when HADAL knows them, otherwise the session) and served round-robin across people, so one person
with many queued requests cannot starve another. Across models, the model with the oldest waiting head goes first. A
request can pass an `onWait` callback that receives its position (1 is next), the model's waiting count, in-flight
count, and estimated wait in milliseconds. Status reports per-model waiting counts, oldest wait, and wait estimates.
Estimates use the endpoint's moving average request duration (or 10 seconds before any request completes) and the
current in-flight count. An aborted signal removes a waiter at once and rejects it with `AbortError`.

## Provider integration

At startup, after loading the config, each endpoint registers as a HADAL provider with the id `endpoint-<name>`:

- `api: "openai-completions"`, `baseUrl` from the endpoint, and models from the configured plus discovered union with
  zero cost, `reasoning: false`, text input, a 128000 context window, and 16384 max output tokens.
- `apiKey` is Pi's reference syntax, not a resolved secret: `$ENV`, `!command`, or the literal `none`.
- `headers` are passed through as configured.
- Provider registration never rewrites `models.json`, `auth.json`, or any file in the `~/.pi/agent` or data folder,
  so existing providers are not changed. A provider id that already exists is left alone and reported in that
  endpoint's `providerError`.

Sessions choose an endpoint model as `endpoint-<name>/<model-id>` in the normal model picker. Requests on endpoint
providers go through the registry's fair queue and cache affinity through an `installEndpointLane` wrapper installed
inside the cache keeper, beside the llama-swap lane. The lock gate remains closest to the wire, so folder-lock policy
still checks the endpoint's base URL.

**Deferred wiring:** each registered endpoint is its own Pi provider, and HADAL's `streamSimple` call carries one model
with one base URL and one key reference. Transparently re-routing one session's request from provider A to provider B
inside Pi AI would have to swap the model object and its authentication mid-request; that is not done here. The
registry's `select` and `acquire` already implement that decision (model, room, cache, queue and failed-endpoint
migration) for callers, routes, and tests; provider-per-endpoint routing is the bounded first version.

## Berth delegation

Berth's documented contracts were verified locally from the Berth source and docs:

- Gateway: `berth gateway` listens on loopback `127.0.0.1:9799` and serves OpenAI-compatible routes under `/v1`
  (`/v1/chat/completions`, `/v1/completions`, `/v1/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`,
  `/v1/responses`, and a merged `/v1/models`). Every route needs the node key as a Bearer token; loopback only.
- Key: `berth key` prints the node key (creating it on first use, mode 600). HADAL's `key: { "command": "berth key" }`
  runs it at request time; the output is never stored or reported.
- Status: `berth status --format json` is read-only and never spawns or loads a model. HADAL parses a bounded safe
  subset of its `api`, `version`, `gpus`, `leases`, `waiting`, and `engines` fields (card, lease, engine, priority,
  state, used/needed bytes, queue position and start estimate, model names, engine up/state/queue). Raw engine error
  text and output are never copied. Status is refreshed at startup, on explicit refresh, and through the status route's
  datasnapshot; it is not probed on the request hot path.

The `kind` field is optional. Use `"kind": "berth"` on a loopback gateway endpoint to attach the Berth lease and engine
snapshot to endpoint status. `berthEndpointPreset()` and `isBerthGatewayUrl()` in `src/server/endpoints/berth.ts` hold
the gateway URL and port check for code and tests.

## ModelHelm status and contract

ModelHelm was read from its public repository `T-Crypt/ModelHelm` (main, checked 2026-12-23; last commit 2026-08-26,
Python 0.1.0, GPL-3.0). It is **not** an OpenAI-compatible HTTP gateway and has no HTTP server:

- It exposes an MCP server over stdio: `MCPServer("modelhelm")` in `src/modelhelm/mcp/server.py`, with `main()`
  calling `server.mcp.run()`.
- Its eight MCP tools are `get_status`, `list_models`, `recommend_model`, `classify_task`, `delegate_task`,
  `get_task_status`, `cancel_task`, and `resume_task`. `delegate_task` runs ModelHelm's own local agent loop against
  LM Studio with policy gates; it is not a plain chat-completions proxy and does not stream tokens to the caller.
- Its configuration is `modelhelm.yaml`; `runtimes.lm-studio.endpoint` defaults to `http://localhost:1234`. It calls
  LM Studio with `GET {endpoint}/api/v0/models` and `POST {endpoint}/v1/chat/completions`.

HADAL therefore does not invent a ModelHelm HTTP endpoint. Use the configured LM Studio (or other runtime) address
directly as a normal `openai` endpoint in `endpoints.json`. `src/server/endpoints/modelhelm.ts` defines the verified
contract constant (`MODELHELM_CONTRACT`), a `ModelHelmAdapter` interface (`status`, optional `recommend`), and the
default `UnconfiguredModelHelmAdapter`, which reports `available: false`, transport `mcp-stdio`, and the reason. A
future MCP client can implement the interface and be injected into the registry without changing routes or status
shapes. Endpoint status includes the adapter's last snapshot under `adapters.modelhelm`.

## Routes and CLI

The built-in `endpoints` module is on by default (Extensions title: Endpoint registry) and serves owner-only routes
under `/api/x/endpoints/`. All routes require sign-in and `X-Pocket: 1`; other people get 404.

| Method and path     | Purpose                                                                                                                                                                          |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET list`          | Safe configured endpoint summaries: name, kind, baseUrl, locality, concurrency, timeout, models, header names, key source.                                                       |
| `GET status`        | Live in-memory snapshot: state, reason, checks, failures, next check, models, discovery error, load, per-model queues, wait estimates, Berth snapshot, ModelHelm adapter status. |
| `GET health`        | Short overall health: `ok`, endpoint states, and ModelHelm availability.                                                                                                         |
| `GET select?model=` | Selection preview for a model (optional `session`), with cached/moved flags and reason.                                                                                          |
| `POST refresh`      | Run configured health/discovery checks and refresh adapters. Body `{ "reload": true }` reloads `endpoints.json` first.                                                           |

```sh
hadal endpoints list --json
hadal endpoints check --json
hadal endpoints check --probe --json --file /path/to/endpoints.json
```

`list` (the default) never contacts endpoints or resolves keys. `check` validates the config locally; with `--probe`
it runs bounded health checks and `/models` discovery, prints per-endpoint state and models, and exits 1 if any
endpoint is not healthy. Both accept `--data-dir DIR` or `--file PATH`. JSON output has stable `ok` and `schemaVersion`
fields. No resolved key, key command, or header value is printed.

## Security

- Endpoint config is owner-only server configuration. No session, guest, or route can edit it in this version, and
  the owner routes never return a resolved key, command output, or header value.
- Probe and discovery requests use the endpoint's declared key reference and headers. Fetch errors are reduced to
  "network error", "timed out", or an HTTP status; the raw error, which can contain a URL or credential, is discarded.
- Key values exist only in memory during use and in KeyResolver's bounded cache. They are not persisted, sent to
  clients, or written to server logs. `KeyResolver.clear()` runs on reload and close.
- The registry reaches loopback, LAN, tailnet, and cloud addresses as the owner configured them, like the existing
  custom-providers discovery. It does not reach other endpoints automatically. A sealed folder-lock session's request
  still passes the lock gate against the endpoint's base URL before anything is sent.
- Berth's status parser and ModelHelm's contract expose only bounded, allow-listed fields; raw CLI output and engine
  error text are never copied into responses.

## Tests

`test/endpoints.test.ts` covers strict parsing and error paths, key resolution, cache bounds, masking, command errors,
discovery timeout, health transitions and backoff, queue concurrency, per-person fairness, wait estimates, abort,
failed endpoint removal with queued work migration, cache-warm selection and visible moves, Berth status and key
command adapters, the ModelHelm boundary, endpoint provider registration, owner-only routes, the stream lane, and CLI
JSON. All network tests use localhost mock servers and temporary data folders; no real model or external network is
used.
