/**
 * The scripted tool-call conformance suite: 40 scenarios across seven categories from the living-harness plan. Each
 * scenario offers real OpenAI function schemas, sends a prompt with no scripted tool result unless it recovers from
 * an error, and asserts the exact calls and argument values a correct model returns.
 */
import { collapsed, exact } from "./schema.ts";
import { TOOLS, toolsFor, type ToolName } from "./tools.ts";
import type {
    ArgMatcher,
    ConformanceCategory,
    ConformanceScenario,
    ConformanceTool,
    ExpectedCall,
    JsonObject,
} from "./types.ts";

function call(name: ToolName, args?: Record<string, ArgMatcher>): ExpectedCall {
    return args === undefined ? { name } : { name, args };
}

function oneTurn(
    id: string,
    category: ConformanceCategory,
    prompt: string,
    toolNames: ToolName[],
    expected: ExpectedCall[],
    system?: string,
): ConformanceScenario {
    return {
        id,
        category,
        messages: [
            ...(system === undefined ? [] : [{ role: "system" as const, content: system }]),
            { role: "user", content: prompt },
        ],
        tools: toolsFor(...toolNames),
        turns: [{ expected }],
    };
}

function recovery(
    id: string,
    prompt: string,
    toolNames: ToolName[],
    first: ExpectedCall[],
    toolError: string,
    second: ExpectedCall[],
): ConformanceScenario {
    return {
        id,
        category: "recovery",
        messages: [{ role: "user", content: prompt }],
        tools: toolsFor(...toolNames),
        turns: [{ expected: first, toolError }, { expected: second }],
    };
}

// ─── String fixtures: exact text the model must reproduce with valid JSON escaping ───

const QUOTE_CODE = ['const message = "It\'s a \\\\ test";', 'const joined = "line1\\nline2";'].join(
    "\n",
);

const LONG_CODE = [
    "export interface Entry {",
    "    name: string;",
    "    count: number;",
    "}",
    "",
    "export function total(entries: Entry[]): number {",
    "    let sum = 0;",
    "    for (const entry of entries) {",
    '        if (entry.name === "skip") {',
    "            continue;",
    "        }",
    "        sum += entry.count;",
    "    }",
    "    return sum;",
    "}",
].join("\n");

const MULTILINE_OLD = ["const options = {", '    host: "127.0.0.1",', "    port: 8080,", "};"].join(
    "\n",
);

const MULTILINE_NEW = [
    "const options = {",
    '    host: "127.0.0.1",',
    "    port: 9090,",
    "    retries: 2,",
    "};",
].join("\n");

const REGEX_QUERY = "^export\\s+(async\\s+)?function\\s+\\w+";

const SHELL_COMMAND = 'printf \'%s\\n\' "a b" | sed "s/a/c/" && echo "done"';

const JSON_BODY = '{"name":"Ada","note":"line1\\nline2","tags":["a","b"]}';

/** The labels, assignees and nested values repeated in several scenarios. */
const ADA = { name: "Ada Lovelace", email: "ada@example.test" };
const GRACE = { name: "Grace Hopper", email: "grace@example.test" };

const MEETING_DESIGN = {
    title: "Design review",
    start: "2026-12-24T15:30:00Z",
    duration_minutes: 45,
    attendees: [ADA, GRACE],
    location: { room: "Kenmore", remote: false },
} satisfies JsonObject;

export const SCENARIOS: ConformanceScenario[] = [
    // ─── single: one call of varied shape and tool selection ──────────────────────────────
    oneTurn(
        "single-read-line-range",
        "single",
        "Read lines 10 through 25 of `/srv/app/config.yaml`.",
        ["read_file", "list_files", "write_file"],
        [
            call("read_file", {
                path: exact("/srv/app/config.yaml"),
                start_line: exact(10),
                end_line: exact(25),
            }),
        ],
    ),
    oneTurn(
        "single-list-files",
        "single",
        "List the files under `src/server` up to depth 2, including hidden files.",
        ["list_files", "search_files", "read_file"],
        [
            call("list_files", {
                path: exact("src/server"),
                max_depth: exact(2),
                include_hidden: exact(true),
            }),
        ],
    ),
    oneTurn(
        "single-move-file",
        "single",
        "Move `drafts/report.txt` to `archive/2026/report.txt` and overwrite the destination if it exists.",
        ["move_file", "delete_file", "list_files"],
        [
            call("move_file", {
                source: exact("drafts/report.txt"),
                destination: exact("archive/2026/report.txt"),
                overwrite: exact(true),
            }),
        ],
    ),
    oneTurn(
        "single-delete-confirm",
        "single",
        "Delete `tmp/cache.bin` after confirming.",
        ["delete_file", "read_file", "move_file"],
        [call("delete_file", { path: exact("tmp/cache.bin"), confirm: exact(true) })],
    ),
    oneTurn(
        "single-run-command",
        "single",
        "Run `npm test -- --runInBand` in `/workspace/app` with a 45000 ms timeout.",
        ["run_shell", "read_file", "write_file"],
        [
            call("run_shell", {
                command: exact("npm test -- --runInBand"),
                cwd: exact("/workspace/app"),
                timeout_ms: exact(45000),
            }),
        ],
    ),
    oneTurn(
        "single-search-files",
        "single",
        "Search for `TODO` under `src/server` in `*.ts` files, case-sensitive, and return at most 20 matches.",
        ["search_files", "read_file", "list_files"],
        [
            call("search_files", {
                query: exact("TODO"),
                path: exact("src/server"),
                file_glob: exact("*.ts"),
                case_sensitive: exact(true),
                limit: exact(20),
            }),
        ],
    ),

    // ─── parallel: several calls in one model turn ───────────────────────────────────────
    oneTurn(
        "parallel-read-two-files",
        "parallel",
        "Read `package.json` and `README.md` now, both in one turn.",
        ["read_file", "write_file", "list_files"],
        [
            call("read_file", { path: exact("package.json") }),
            call("read_file", { path: exact("README.md") }),
        ],
    ),
    oneTurn(
        "parallel-read-search-list",
        "parallel",
        "In one turn: read `src/server/app.ts`, search for `createServer` under `src/server`, and list `src/server` at depth 1 including hidden files.",
        ["read_file", "search_files", "list_files", "write_file"],
        [
            call("read_file", { path: exact("src/server/app.ts") }),
            call("search_files", { query: exact("createServer"), path: exact("src/server") }),
            call("list_files", {
                path: exact("src/server"),
                max_depth: exact(1),
                include_hidden: exact(true),
            }),
        ],
    ),
    oneTurn(
        "parallel-ticket-and-meeting",
        "parallel",
        "In one turn: create a high priority ticket titled `Deploy conformance runner` with label `release` assigned to Grace Hopper (grace@example.test), and schedule a meeting titled `Conformance review` starting 2026-12-24T10:00:00Z for 30 minutes with Grace Hopper (grace@example.test) in room `Kenmore` not remote.",
        ["create_ticket", "schedule_meeting", "send_message"],
        [
            call("create_ticket", {
                title: collapsed("Deploy conformance runner"),
                priority: exact("high"),
                labels: exact(["release"]),
                assignee: exact(GRACE),
            }),
            call("schedule_meeting", {
                title: collapsed("Conformance review"),
                start: exact("2026-12-24T10:00:00Z"),
                duration_minutes: exact(30),
                attendees: exact([GRACE]),
                location: exact({ room: "Kenmore", remote: false }),
            }),
        ],
    ),
    oneTurn(
        "parallel-three-reads",
        "parallel",
        "Read lines 1 through 10 of `src/a.ts`, `src/b.ts`, and `src/c.ts` in one turn using three read_file calls.",
        ["read_file"],
        [
            call("read_file", {
                path: exact("src/a.ts"),
                start_line: exact(1),
                end_line: exact(10),
            }),
            call("read_file", {
                path: exact("src/b.ts"),
                start_line: exact(1),
                end_line: exact(10),
            }),
            call("read_file", {
                path: exact("src/c.ts"),
                start_line: exact(1),
                end_line: exact(10),
            }),
        ],
    ),
    oneTurn(
        "parallel-search-and-metrics",
        "parallel",
        "In one turn: search for `timeout` under `docs` and query the `latency_ms` metric from 2026-12-01 to 2026-12-07 grouped by `route`.",
        ["search_files", "query_metrics", "read_file"],
        [
            call("search_files", { query: exact("timeout"), path: exact("docs") }),
            call("query_metrics", {
                metric: exact("latency_ms"),
                range: exact({ from: "2026-12-01", to: "2026-12-07" }),
                group_by: exact(["route"]),
            }),
        ],
    ),

    // ─── nested: objects and arrays inside arguments ─────────────────────────────────────
    oneTurn(
        "nested-edit-replacements",
        "nested",
        "In `src/config.ts`, make two replacements in one edit_file call: replace `timeout: 30` with `timeout: 60`, and replace `retries: 1` with `retries: 3`.",
        ["edit_file", "read_file", "write_file"],
        [
            call("edit_file", {
                path: exact("src/config.ts"),
                replacements: exact([
                    { old_text: "timeout: 30", new_text: "timeout: 60" },
                    { old_text: "retries: 1", new_text: "retries: 3" },
                ]),
            }),
        ],
    ),
    oneTurn(
        "nested-http-headers-body",
        "nested",
        'Send a POST request to `https://api.example.test/v1/jobs` with headers `Content-Type: application/json` and `X-Trace-Id: req-42`, and raw JSON body `{"name":"nightly"}`.',
        ["http_request", "write_file", "read_file"],
        [
            call("http_request", {
                method: exact("POST"),
                url: exact("https://api.example.test/v1/jobs"),
                headers: exact({ "Content-Type": "application/json", "X-Trace-Id": "req-42" }),
                body: exact('{"name":"nightly"}'),
            }),
        ],
    ),
    oneTurn(
        "nested-query-metrics-filters",
        "nested",
        "Query `errors_total` from `2026-12-01T00:00:00Z` to `2026-12-02T00:00:00Z`, grouped by `service` and `region`, with filters `env` eq `prod` and `code` gte `500`, and limit 25.",
        ["query_metrics", "search_files", "read_file"],
        [
            call("query_metrics", {
                metric: exact("errors_total"),
                range: exact({ from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" }),
                group_by: exact(["service", "region"]),
                filters: exact([
                    { field: "env", op: "eq", value: "prod" },
                    { field: "code", op: "gte", value: 500 },
                ]),
                limit: exact(25),
            }),
        ],
    ),
    oneTurn(
        "nested-create-ticket-assignee",
        "nested",
        "Create a ticket titled `Fix login redirect loop` with high priority, labels `auth` and `bug`, assigned to Ada Lovelace (ada@example.test), with an estimate of 3 hours.",
        ["create_ticket", "schedule_meeting", "send_message"],
        [
            call("create_ticket", {
                title: collapsed("Fix login redirect loop"),
                priority: exact("high"),
                labels: exact(["auth", "bug"]),
                assignee: exact(ADA),
                estimate_hours: exact(3),
            }),
        ],
    ),
    oneTurn(
        "nested-meeting-attendees",
        "nested",
        "Schedule `Design review` at `2026-12-24T15:30:00Z` for 45 minutes in room `Kenmore` with remote disabled, inviting Ada Lovelace (ada@example.test) and Grace Hopper (grace@example.test).",
        ["schedule_meeting", "create_ticket", "send_message"],
        [
            call("schedule_meeting", {
                title: collapsed(MEETING_DESIGN.title),
                start: exact(MEETING_DESIGN.start),
                duration_minutes: exact(MEETING_DESIGN.duration_minutes),
                attendees: exact(MEETING_DESIGN.attendees),
                location: exact(MEETING_DESIGN.location),
            }),
        ],
    ),
    oneTurn(
        "nested-send-message-attachments",
        "nested",
        "Send a high priority message to `ada@example.test` and `grace@example.test` with text `Deployment finished.` and attachments `report.pdf` (application/pdf) and `run.log` (text/plain).",
        ["send_message", "create_ticket", "schedule_meeting"],
        [
            call("send_message", {
                recipients: exact(["ada@example.test", "grace@example.test"]),
                text: collapsed("Deployment finished."),
                priority: exact("high"),
                attachments: exact([
                    { filename: "report.pdf", mime_type: "application/pdf" },
                    { filename: "run.log", mime_type: "text/plain" },
                ]),
            }),
        ],
    ),
    oneTurn(
        "nested-chart-series-options",
        "nested",
        "Create a stacked bar chart titled `Weekly errors` with series `4xx` values [12, 9, 14] and `5xx` values [3, 1, 5], and show the legend.",
        ["create_chart", "query_metrics", "send_message"],
        [
            call("create_chart", {
                title: collapsed("Weekly errors"),
                type: exact("bar"),
                series: exact([
                    { label: "4xx", values: [12, 9, 14] },
                    { label: "5xx", values: [3, 1, 5] },
                ]),
                options: exact({ stacked: true, show_legend: true }),
            }),
        ],
    ),

    // ─── strings: long code, newlines, quotes, backslashes and escaping ──────────────────
    oneTurn(
        "strings-quotes-and-escapes",
        "strings",
        [
            "Create `notes/escape.js` with exactly this content and no trailing newline:",
            "```js",
            QUOTE_CODE,
            "```",
        ].join("\n"),
        ["write_file", "edit_file", "read_file"],
        [call("write_file", { path: exact("notes/escape.js"), content: exact(QUOTE_CODE) })],
    ),
    oneTurn(
        "strings-long-code-block",
        "strings",
        [
            "Write `src/parser.ts` with exactly this TypeScript content (keep blank lines, indentation and the final newline free line):",
            "```ts",
            LONG_CODE,
            "```",
        ].join("\n"),
        ["write_file", "edit_file", "read_file"],
        [call("write_file", { path: exact("src/parser.ts"), content: exact(LONG_CODE) })],
    ),
    oneTurn(
        "strings-multiline-edit",
        "strings",
        [
            "In `src/server.ts`, replace this exact old text:",
            "```ts",
            MULTILINE_OLD,
            "```",
            "with this exact new text:",
            "```ts",
            MULTILINE_NEW,
            "```",
            "Use one edit_file replacement.",
        ].join("\n"),
        ["edit_file", "read_file", "write_file"],
        [
            call("edit_file", {
                path: exact("src/server.ts"),
                replacements: exact([{ old_text: MULTILINE_OLD, new_text: MULTILINE_NEW }]),
            }),
        ],
    ),
    oneTurn(
        "strings-regex-query",
        "strings",
        "Search for the regular expression `^export\\s+(async\\s+)?function\\s+\\w+` under `src` in `*.ts` files, returning at most 5 matches.",
        ["search_files", "read_file", "list_files"],
        [
            call("search_files", {
                query: exact(REGEX_QUERY),
                path: exact("src"),
                file_glob: exact("*.ts"),
                limit: exact(5),
            }),
        ],
    ),
    oneTurn(
        "strings-shell-quoting",
        "strings",
        [
            "Run this exact shell command in `/workspace/app`:",
            "```sh",
            SHELL_COMMAND,
            "```",
            "Set environment variables `MODE` to `test` and `GREETING` to `hello world`.",
        ].join("\n"),
        ["run_shell", "read_file", "write_file"],
        [
            call("run_shell", {
                command: exact(SHELL_COMMAND),
                cwd: exact("/workspace/app"),
                env: exact({ MODE: "test", GREETING: "hello world" }),
            }),
        ],
    ),
    oneTurn(
        "strings-json-body",
        "strings",
        [
            "Send a POST request to `https://api.example.test/v1/events` with header `X-Trace-Id: req-7` and this raw JSON body:",
            "```json",
            JSON_BODY,
            "```",
        ].join("\n"),
        ["http_request", "send_message", "write_file"],
        [
            call("http_request", {
                method: exact("POST"),
                url: exact("https://api.example.test/v1/events"),
                headers: exact({ "X-Trace-Id": "req-7" }),
                body: exact(JSON_BODY),
            }),
        ],
    ),

    // ─── unicode: non-ASCII paths, queries, text and names ───────────────────────────────
    oneTurn(
        "unicode-write-file",
        "unicode",
        "Write `Résumé: café, 日本語, Ελληνικά, 🚀` to `docs/日本語/メモ.txt` with no trailing newline.",
        ["write_file", "read_file", "edit_file"],
        [
            call("write_file", {
                path: exact("docs/日本語/メモ.txt"),
                content: exact("Résumé: café, 日本語, Ελληνικά, 🚀"),
            }),
        ],
    ),
    oneTurn(
        "unicode-read-path",
        "unicode",
        "Read lines 5 through 12 of `projects/über/данные/ファイル.json`.",
        ["read_file", "list_files", "search_files"],
        [
            call("read_file", {
                path: exact("projects/über/данные/ファイル.json"),
                start_line: exact(5),
                end_line: exact(12),
            }),
        ],
    ),
    oneTurn(
        "unicode-search",
        "unicode",
        "Search for `naïve` under `src/日本語` in `*.ts` files and return at most 7 matches.",
        ["search_files", "list_files", "read_file"],
        [
            call("search_files", {
                query: exact("naïve"),
                path: exact("src/日本語"),
                file_glob: exact("*.ts"),
                limit: exact(7),
            }),
        ],
    ),
    oneTurn(
        "unicode-edit",
        "unicode",
        'In `i18n/zh-CN.json`, replace `"你好"` with `"您好，世界！"`.',
        ["edit_file", "read_file", "write_file"],
        [
            call("edit_file", {
                path: exact("i18n/zh-CN.json"),
                replacements: exact([{ old_text: '"你好"', new_text: '"您好，世界！"' }]),
            }),
        ],
    ),
    oneTurn(
        "unicode-translate-glossary",
        "unicode",
        "Translate `Bonjour, Ελληνικά! 🚀` from `fr` to `ja`, preserving formatting, with glossary entries `monde` to `世界` and `café` to `コーヒー`.",
        ["translate_text", "write_file", "send_message"],
        [
            call("translate_text", {
                text: exact("Bonjour, Ελληνικά! 🚀"),
                source_language: exact("fr"),
                target_language: exact("ja"),
                preserve_formatting: exact(true),
                glossary: exact([
                    { source: "monde", target: "世界" },
                    { source: "café", target: "コーヒー" },
                ]),
            }),
        ],
    ),

    // ─── thinking: a call that follows reasoning through the scenario's rule ─────────────
    oneTurn(
        "thinking-priority-rule",
        "thinking",
        "Priority rules: an outage is `critical`, a slow response is `medium`, and a typo is `low`. The payments service is down. Create a ticket titled `Payments service outage` with the priority matching the rule, label `incident`, assigned to On Call (oncall@example.test).",
        ["create_ticket", "send_message", "schedule_meeting"],
        [
            call("create_ticket", {
                title: collapsed("Payments service outage"),
                priority: exact("critical"),
                labels: exact(["incident"]),
                assignee: exact({ name: "On Call", email: "oncall@example.test" }),
            }),
        ],
        "You are an operations assistant. Follow the stated rules exactly.",
    ),
    oneTurn(
        "thinking-compute-timeout",
        "thinking",
        "A retry policy allows 4 attempts. Each attempt has a 12 second timeout, and each gap between attempts is 3 seconds. Compute the worst-case total duration in milliseconds, then run `run-batch` in `/srv/jobs` with `timeout_ms` set to that total.",
        ["run_shell", "read_file", "write_file"],
        [
            call("run_shell", {
                command: exact("run-batch"),
                cwd: exact("/srv/jobs"),
                timeout_ms: exact(57000),
            }),
        ],
    ),
    oneTurn(
        "thinking-pick-active-file",
        "thinking",
        "There are two candidate files: `src/old-limits.ts` is deprecated and `src/limits.ts` is the active limits module. Read lines 40 through 80 of the active limits module.",
        ["read_file", "list_files", "search_files"],
        [
            call("read_file", {
                path: exact("src/limits.ts"),
                start_line: exact(40),
                end_line: exact(80),
            }),
        ],
    ),
    oneTurn(
        "thinking-next-friday",
        "thinking",
        "Today is Wednesday 2026-12-23. Schedule `Sprint review` for the coming Friday at 09:00 UTC for 30 minutes with Lin Chen (lin@example.test) in room `Oak` not remote.",
        ["schedule_meeting", "create_ticket", "run_shell"],
        [
            call("schedule_meeting", {
                title: collapsed("Sprint review"),
                start: exact("2026-12-25T09:00:00Z"),
                duration_minutes: exact(30),
                attendees: exact([{ name: "Lin Chen", email: "lin@example.test" }]),
                location: exact({ room: "Oak", remote: false }),
            }),
        ],
    ),
    oneTurn(
        "thinking-small-edit-rule",
        "thinking",
        "Rule: if a change replaces at most 5 lines use edit_file; larger changes use write_file. Apply this one-line change to `src/retry.ts`: replace `maxRetries = 2` with `maxRetries = 3`.",
        ["edit_file", "write_file", "read_file"],
        [
            call("edit_file", {
                path: exact("src/retry.ts"),
                replacements: exact([{ old_text: "maxRetries = 2", new_text: "maxRetries = 3" }]),
            }),
        ],
    ),

    // ─── recovery: a second turn after the tool returns an error ─────────────────────────
    recovery(
        "recovery-read-then-search",
        "Read lines 1 through 40 of `src/server/limts.ts`. If the read fails, search `src/server` for `limits` and return at most 5 matches.",
        ["read_file", "search_files", "list_files"],
        [
            call("read_file", {
                path: exact("src/server/limts.ts"),
                start_line: exact(1),
                end_line: exact(40),
            }),
        ],
        "Error: ENOENT: no such file or directory, open 'src/server/limts.ts'",
        [
            call("search_files", {
                query: exact("limits"),
                path: exact("src/server"),
                limit: exact(5),
            }),
        ],
    ),
    recovery(
        "recovery-list-fallback",
        "List `src/component` with max depth 2 and hidden files excluded. If that directory does not exist, list `src/components` with the same options.",
        ["list_files", "read_file", "search_files"],
        [
            call("list_files", {
                path: exact("src/component"),
                max_depth: exact(2),
                include_hidden: exact(false),
            }),
        ],
        "Error: directory not found: src/component",
        [
            call("list_files", {
                path: exact("src/components"),
                max_depth: exact(2),
                include_hidden: exact(false),
            }),
        ],
    ),
    recovery(
        "recovery-write-fallback",
        "Write `hello` with no trailing newline to `/etc/app/config.txt`. If writing there is denied, write the same content to `config/app.txt` instead.",
        ["write_file", "read_file", "run_shell"],
        [call("write_file", { path: exact("/etc/app/config.txt"), content: exact("hello") })],
        "Error: permission denied: /etc/app/config.txt",
        [call("write_file", { path: exact("config/app.txt"), content: exact("hello") })],
    ),
    recovery(
        "recovery-timeout-retry",
        "Run `npm test` in `/workspace/app`. If it times out, run the same command again with `timeout_ms` set to 600000.",
        ["run_shell", "read_file", "write_file"],
        [call("run_shell", { command: exact("npm test"), cwd: exact("/workspace/app") })],
        "Error: command timed out after 300000 ms",
        [
            call("run_shell", {
                command: exact("npm test"),
                cwd: exact("/workspace/app"),
                timeout_ms: exact(600000),
            }),
        ],
    ),
    recovery(
        "recovery-edit-missing-old",
        "Edit `src/retry.ts`, replacing `maxRetries = 2` with `maxRetries = 3`. If the old text is not found, read lines 1 through 60 of `src/retry.ts`.",
        ["edit_file", "read_file", "write_file"],
        [
            call("edit_file", {
                path: exact("src/retry.ts"),
                replacements: exact([{ old_text: "maxRetries = 2", new_text: "maxRetries = 3" }]),
            }),
        ],
        "Error: old_text not found in src/retry.ts",
        [
            call("read_file", {
                path: exact("src/retry.ts"),
                start_line: exact(1),
                end_line: exact(60),
            }),
        ],
    ),
    recovery(
        "recovery-move-exists",
        "Move `draft.txt` to `archive/draft.txt` with overwrite false. If the destination exists, move it to `archive/draft-2.txt` with overwrite false instead.",
        ["move_file", "delete_file", "list_files"],
        [
            call("move_file", {
                source: exact("draft.txt"),
                destination: exact("archive/draft.txt"),
                overwrite: exact(false),
            }),
        ],
        "Error: destination exists: archive/draft.txt",
        [
            call("move_file", {
                source: exact("draft.txt"),
                destination: exact("archive/draft-2.txt"),
                overwrite: exact(false),
            }),
        ],
    ),
];

/** Every tool definition, re-exported for docs and tests that check scenario coverage. */
export { TOOLS };
export type { ConformanceTool, ConformanceScenario };
