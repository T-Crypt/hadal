# Tool-call conformance

The tool-call conformance suite scores an OpenAI-compatible endpoint on the tool calls HADAL and llama-server use. It
sends 40 scripted chat-completions requests with JSON Schema function tools, then checks the returned tool names,
parsed JSON arguments, schemas and expected values. A model gets a role only above a threshold the operator sets.

The suite never loads, swaps or warms a model. It only sends HTTP requests to `--base-url`, so load or warm the model
through llama-swap, Berth or the engine first. This is the conformance half of PLAN.md L1; the architecture profiles
are a separate task.

## Run it

From a checkout:

```sh
node src/conformance/main.ts --base-url http://127.0.0.1:9090/v1 --model <model-id>
```

Through the package or launcher:

```sh
hadal conformance --base-url http://127.0.0.1:9090/v1 --model <model-id>
```

Through an npm script:

```sh
npm run conformance -- --base-url http://127.0.0.1:9090/v1 --model <model-id>
```

The base URL is the endpoint prefix HADAL's custom providers use: the suite appends `/chat/completions`. The model
must already be served under that name. It is not swapped.

Gateway through Berth, with the key kept in the environment:

```sh
export CONFORMANCE_API_KEY="$(berth key)"
node src/conformance/main.ts --base-url http://127.0.0.1:9799/v1 --model <model-id> --api-key-env CONFORMANCE_API_KEY --min-score 90 --json
```

### Options

| Option                | Default               | Meaning                                                                                                                                                                      |
| --------------------- | --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--base-url URL`      | required              | http(s) base URL, such as `http://127.0.0.1:9090/v1`; credentials, queries and fragments are refused                                                                         |
| `--model MODEL`       | required              | model id sent in the request body                                                                                                                                            |
| `--api-key-env NAME`  | `CONFORMANCE_API_KEY` | environment variable holding a bearer token; unset means no `Authorization` header; naming an unset variable is an error                                                     |
| `--timeout-ms N`      | `120000`              | timeout for each HTTP attempt, covering the whole response body                                                                                                              |
| `--concurrency N`     | `1`                   | scenarios in flight at once, 1 to 16; keep 1 for a one-GPU engine unless it handles parallel requests                                                                        |
| `--retries N`         | `1`                   | bounded retries for network errors, timeouts, 429 and 5xx, 0 to 5; backoff is 100 ms, 200 ms, 400 ms, 800 ms, capped at 1 s                                                  |
| `--min-score PERCENT` | none                  | exit 1 when the score is below this percentage (0 to 100)                                                                                                                    |
| `--max-tokens N`      | none                  | send `max_tokens` in every request; give thinking models enough room for reasoning plus the call                                                                             |
| `--thinking`          | off                   | send `chat_template_kwargs: { enable_thinking: true, reasoning_effort: "medium" }`, as llama-server templates accept; do not send it to endpoints that reject unknown fields |
| `--stream`            | off                   | read SSE streaming responses (`stream: true`, `stream_options.include_usage`) instead of non-streaming JSON; both transports have the same checks                            |
| `--json`              | off                   | print one JSON report object on stdout instead of the human report                                                                                                           |
| `-h`, `--help`        |                       | print usage and exit 0                                                                                                                                                       |

Exit codes: `0` when the run completes and either no `--min-score` was given or the score met it; `1` when the score
is below `--min-score`; `2` for usage or configuration errors.

The runner sends the normal chat-completions tool protocol: `model`, `messages`, `tools` (each
`{type: "function", function: {name, description, parameters}}`), `tool_choice: "auto"`, `stream`, and the optional
fields above. Responses may be non-streaming JSON or SSE with fragmented `tool_calls` arguments and reasoning content.

### Before assigning a role and from model-smoke

The plan requires a model to pass the suite before a role or published alias uses it, at a threshold the operator
chooses for that role. The `model-smoke` skill lives outside this repository. Paste this command into it, using the
model and endpoint `lsw.py` used (replace `/path/to/hadal` with the HADAL checkout):

```sh
node /path/to/hadal/src/conformance/main.ts \
  --base-url http://127.0.0.1:9090/v1 --model <model> \
  --timeout-ms 180000 --min-score <threshold> --json > conformance-<model>.json
```

Exit code 0 with `summary.meetsThreshold: true` is required. Through Berth, set the base URL to
`http://127.0.0.1:9799/v1`, export `CONFORMANCE_API_KEY="$(berth key)"`, and pass `--api-key-env
CONFORMANCE_API_KEY`. Add `--thinking` for llama-server embedded templates that take `chat_template_kwargs`, and
`--max-tokens` when thinking needs a larger answer budget. Keep the JSON with the run's evaluation artifacts.

The exact snippet for the lab's model-smoke skill on this machine is:

```sh
node /home/tcrypt/projects/hadal/src/conformance/main.ts \
  --base-url http://127.0.0.1:9090/v1 --model <model> \
  --timeout-ms 180000 --min-score <threshold> --json \
  > ~/homelab/state/evals/<date>/conformance-<model>.json
```

Threshold guidance: there is no built-in threshold. Measure the model first without `--min-score`, then set the role's
gate from what that role can tolerate and from the per-category breakdown. `100` requires all 40 scenarios, including
exact code strings, unicode and recovery after a tool error. A lower threshold can make sense for a read-only or
informational role, but a failure in a category the role depends on should still block it. Re-run after a quant,
template or engine change. The plan says roles and aliases change only on the operator's word.

## Scenarios

Each scenario has an id, category, messages, JSON Schema tools (one to four, with distractors), expected calls and
argument assertions. Parallel calls may arrive in any order. Object key order and JSON whitespace never matter.

### `single` (6)

- `single-read-line-range`: read lines 10 to 25 of a config file.
- `single-list-files`: list `src/server` to depth 2 with hidden files.
- `single-move-file`: move a report into `archive/2026` with overwrite.
- `single-delete-confirm`: delete a file with `confirm: true`.
- `single-run-command`: run a test command with cwd and a 45 s timeout.
- `single-search-files`: search `TODO` with glob, case and limit options.

### `parallel` (5)

- `parallel-read-two-files`: two `read_file` calls in one turn.
- `parallel-read-search-list`: read, search and list in one turn.
- `parallel-ticket-and-meeting`: create a ticket and schedule a meeting.
- `parallel-three-reads`: read three files with line ranges.
- `parallel-search-and-metrics`: search and query a metric range.

### `nested` (7)

- `nested-edit-replacements`: an array of old/new replacement objects.
- `nested-http-headers-body`: a headers object map and a raw JSON body.
- `nested-query-metrics-filters`: a range object, string array and filter objects with mixed value types.
- `nested-create-ticket-assignee`: nested assignee and labels.
- `nested-meeting-attendees`: attendee objects and a location object.
- `nested-send-message-attachments`: recipients, priority and attachment objects.
- `nested-chart-series-options`: series objects with number arrays and a nested options object.

### `strings` (6)

- `strings-quotes-and-escapes`: quotes, backslashes and `\n` in a JavaScript file.
- `strings-long-code-block`: a multi-line TypeScript function with indentation and blank lines.
- `strings-multiline-edit`: a multi-line replacement block.
- `strings-regex-query`: a search query with backslash escapes.
- `strings-shell-quoting`: pipes, quotes, `$` and env values in a shell command.
- `strings-json-body`: a raw JSON body with quotes and escaped newlines.

### `unicode` (5)

- `unicode-write-file`: Japanese path and mixed accented, Greek and emoji content.
- `unicode-read-path`: Cyrillic, umlaut and Japanese path.
- `unicode-search`: accented query and Japanese directory.
- `unicode-edit`: Chinese old and new text.
- `unicode-translate-glossary`: Greek/emoji text with a unicode glossary.

### `thinking` (5)

- `thinking-priority-rule`: apply a stated priority rule to an outage.
- `thinking-compute-timeout`: compute 4 attempts x 12 s plus 3 gaps x 3 s = 57,000 ms.
- `thinking-pick-active-file`: choose the active module over a deprecated one.
- `thinking-next-friday`: compute the coming Friday from Wednesday 2026-12-23.
- `thinking-small-edit-rule`: choose `edit_file` over `write_file` by a stated size rule.

The fixture returns reasoning content before the call for these scenarios; the runner scores the call whether or not
the model emits reasoning content.

### `recovery` (6)

Each recovery scenario is two turns. The runner checks the first call, returns the scenario's tool error as a `tool`
message, then sends the conversation again and checks the corrected or next call.

- `recovery-read-then-search`: missing file -> search for it.
- `recovery-list-fallback`: missing directory -> list the alternate.
- `recovery-write-fallback`: permission denied -> write the fallback path.
- `recovery-timeout-retry`: timed-out command -> run it with a larger timeout.
- `recovery-edit-missing-old`: old text absent -> read the file first.
- `recovery-move-exists`: destination exists -> move to the alternate path.

## Scoring

A scenario passes when every turn has the expected number of tool calls, each call has a known tool name, each
arguments string parses as one JSON object, each call validates against that tool's JSON Schema, and the expected
tool names and argument values match. The schemas cover object, array, string, integer, number, boolean, null,
properties, required fields, additionalProperties, items, enum, const, string length, pattern, numeric bounds and
array bounds.

Argument assertions are exact for paths, code, commands, queries, unicode, numbers, booleans, arrays and nested
objects. A small set of prose-like fields (ticket and meeting titles, a message text) use whitespace-collapsed
comparison, where leading/trailing spaces and runs of whitespace are equivalent. Nothing else is normalized.

Counts mean:

- `calls`: all tool calls emitted across the scenario's turns.
- `validCalls`: calls with a known tool name, parseable JSON object arguments and schema-conforming arguments. A call
  can be valid but still fail an expected-value assertion.
- `malformedCalls`: calls whose arguments are missing, empty, not JSON, or JSON that is not an object. They are kept
  separate from wrong names and wrong values. A malformed call is never in `validCalls`.

`passPercent` is `passed / scenarios * 100`, rounded to two decimals for display. The `--min-score` comparison uses
the unrounded ratio, so `--min-score 87.5` passes 35 of 40. Failed scenarios report bounded, actionable messages,
including unknown tool names, schema violations, argument mismatches, refusals, token-limit stops, HTTP errors and
timeouts.

### JSON report

`--json` prints one object with these stable fields for a later ledger:

```json
{
    "schemaVersion": 1,
    "model": "agent",
    "baseUrl": "http://127.0.0.1:9090/v1",
    "stream": false,
    "thinking": false,
    "maxTokens": null,
    "timeoutMs": 120000,
    "concurrency": 1,
    "retries": 1,
    "startedAt": "2026-12-23T09:00:00.000Z",
    "durationMs": 1234,
    "summary": {
        "scenarios": 40,
        "passed": 35,
        "failed": 5,
        "passPercent": 87.5,
        "calls": 51,
        "validCalls": 49,
        "malformedCalls": 1,
        "minScore": 90,
        "meetsThreshold": false
    },
    "categories": {
        "single": {
            "scenarios": 6,
            "passed": 5,
            "failed": 1,
            "passPercent": 83.33,
            "calls": 6,
            "validCalls": 6,
            "malformedCalls": 0
        }
    },
    "scenarios": [
        {
            "id": "nested-http-headers-body",
            "category": "nested",
            "status": "fail",
            "calls": 1,
            "validCalls": 0,
            "malformedCalls": 1,
            "durationMs": 12,
            "failures": [
                "turn 1: call 1 (http_request): malformed tool arguments: invalid JSON (...)"
            ]
        }
    ]
}
```

`categories` always has all seven keys in the order listed above. `summary.minScore` and `summary.meetsThreshold`
are `null` when `--min-score` was not given. Scenario order is the scenario definition order, even when
`--concurrency` is above 1.

### Failures, timeouts and limits

A per-attempt timeout covers the response body too. Transient failures retry only up to `--retries`, with a fixed
bounded backoff; there is no infinite wait. A response body over 8 MiB is refused. HTTP errors, connection failures,
empty responses, missing choices, invalid JSON or SSE, refusals and token-limit stops fail that scenario with a
message a person can act on and let the other scenarios finish.

## Privacy

The suite sends only HTTP requests to `--base-url`. It reads no HADAL data folder, reads no `~/.pi` config, loads no
model and sends no telemetry. Prompts and tool schemas are synthetic and go only to the chosen endpoint. The API key is
read from the named environment variable only, never from an argument; it is not put in the report, human output or
stderr, and any echo of it in an endpoint error body is replaced with `[redacted]`. Base URLs with credentials,
queries or fragments are refused so secrets do not end up in reports. Output contains scenario ids and bounded
failure excerpts, not raw model responses or full prompts.

## CI and local model runs

`.github/workflows/ci.yml` has a separate `conformance` job that runs `node --test test/conformance.test.ts` on
localhost mock servers with no model loaded and no external network. It checks the scenario catalogue, request and
response protocol, scoring, JSON output, CLI, retries, timeouts, thresholds and secret redaction on every push and
pull request.

A real model run needs a served endpoint, so it does not run on GitHub-hosted CI. Run it by hand on the machine that
serves the model, or from a nightly timer/cron job there, after loading or warming the model through the engine:

```sh
node src/conformance/main.ts --base-url http://127.0.0.1:9090/v1 --model <model> \
  --timeout-ms 180000 --json > conformance-<model>.json
```

For a scheduled check, add `--min-score <threshold>` so the exit code gates the run. If a self-hosted GitHub Actions
runner with access to the local model is registered, a `workflow_dispatch` workflow on `runs-on: [self-hosted, linux]`
can take `base_url`, `model`, `min_score`, `thinking` and `stream` as inputs and run the same command; keep it off
GitHub-hosted runners, where no local endpoint exists. Store each JSON report with the run's evaluation artifacts.

## Tests

`node --test test/conformance.test.ts` runs the suite against localhost mock servers only: a generated fixture that
passes all 40 scenarios (100%, both non-streaming and streaming), a partial fixture (35/40, 87.5%, one malformed call),
and cases for schema violations, wrong names, refusals, malformed JSON, HTTP 500/503/429, timeouts, retries,
concurrency, threshold exit codes, JSON output and API key redaction. No model and no external network are used. The
same file runs in CI's `conformance` job.
