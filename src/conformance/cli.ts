/**
 * Command-line parsing and running for HADAL's tool-call conformance suite. Configuration errors exit 2; a completed
 * run exits 1 only when the operator set `--min-score` and the score is below it. API keys come from an environment
 * variable named by `--api-key-env`, never from an argument, and are never printed.
 */
import { errorMessage, normalizeBaseUrl } from "./protocol.ts";
import { formatReport, runConformance } from "./runner.ts";
import { type ConformanceConfig, type ConformanceReport } from "./types.ts";

export class CliUsageError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "CliUsageError";
    }
}

export const DEFAULT_API_KEY_ENV = "CONFORMANCE_API_KEY";
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_CONCURRENCY = 1;
export const DEFAULT_RETRIES = 1;

export const HELP = `Usage: hadal conformance --base-url URL --model MODEL [options]
       node src/conformance/main.ts --base-url URL --model MODEL [options]

Runs HADAL's tool-call conformance suite: 40 scripted OpenAI-compatible chat-completions
requests (single, parallel, nested, strings, unicode, thinking, recovery) and scores the
model's tool calls, JSON arguments, schemas and expected values. It never loads or starts
a model itself; it only sends HTTP requests to the endpoint you name. Prompts and tool
schemas leave this machine only to that endpoint.

Options:
  --base-url URL        HTTP(S) endpoint base URL, such as http://127.0.0.1:9090/v1 (required)
  --model MODEL         Model name sent in the request body (required)
  --api-key-env NAME    Environment variable holding a bearer token
                        (default ${DEFAULT_API_KEY_ENV}; unset means no Authorization header)
  --timeout-ms N        Timeout per HTTP attempt in milliseconds (default ${String(DEFAULT_TIMEOUT_MS)})
  --concurrency N       Scenarios in flight at once, 1-16 (default ${String(DEFAULT_CONCURRENCY)})
  --retries N           Bounded retries for network errors, timeouts, 429 and 5xx, 0-5 (default ${String(DEFAULT_RETRIES)})
  --min-score PERCENT   Exit 1 when the pass percentage is below PERCENT (0-100)
  --max-tokens N        Send max_tokens in every request
  --thinking            Send llama.cpp chat_template_kwargs enable_thinking=true and
                        reasoning_effort=medium in every request
  --stream              Read streaming SSE responses instead of non-streaming JSON
  --json                Print one machine-readable JSON report object on stdout
  -h, --help            Show this help

Exit codes:
  0  run completed, and the threshold passed when --min-score was given
  1  run completed but the score is below --min-score
  2  usage or configuration error

The API key is read from the environment only (for example CONFORMANCE_API_KEY=... or
--api-key-env MY_TOKEN) and is never accepted as an argument or printed. Output contains
no prompts or raw model responses; failures name scenario ids and bounded error text.

The model must already be served by the endpoint. For llama-swap or Berth, load or allow
the model through the engine's normal rules; this command does not swap models. Put the
exact command in the model-smoke runbook and run it before assigning a role.
`;

export interface ParsedCli {
    help: boolean;
    baseUrl?: string;
    model?: string;
    apiKeyEnv: string;
    explicitApiKeyEnv: boolean;
    timeoutMs: number;
    concurrency: number;
    retries: number;
    stream: boolean;
    thinking: boolean;
    json: boolean;
    maxTokens?: number;
    minScore?: number;
}

function parseInteger(name: string, raw: string, min: number, max: number): number {
    if (!/^\d+$/.test(raw)) {
        throw new CliUsageError(`${name} must be a whole number.`);
    }

    const value = Number(raw);

    if (!Number.isSafeInteger(value) || value < min || value > max) {
        throw new CliUsageError(`${name} must be between ${String(min)} and ${String(max)}.`);
    }

    return value;
}

function parseScore(raw: string): number {
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)) {
        throw new CliUsageError("--min-score must be a number from 0 to 100.");
    }

    const value = Number(raw);

    if (!Number.isFinite(value) || value < 0 || value > 100) {
        throw new CliUsageError("--min-score must be a number from 0 to 100.");
    }

    return value;
}

/** Parse the conformance CLI's flags without touching the network or the environment. */
export function parseCliArgs(argv: string[]): ParsedCli {
    const parsed: ParsedCli = {
        help: false,
        apiKeyEnv: DEFAULT_API_KEY_ENV,
        explicitApiKeyEnv: false,
        timeoutMs: DEFAULT_TIMEOUT_MS,
        concurrency: DEFAULT_CONCURRENCY,
        retries: DEFAULT_RETRIES,
        stream: false,
        thinking: false,
        json: false,
    };

    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]!;

        if (arg === "--help" || arg === "-h") {
            parsed.help = true;

            continue;
        }

        if (arg === "--stream") {
            parsed.stream = true;

            continue;
        }

        if (arg === "--thinking") {
            parsed.thinking = true;

            continue;
        }

        if (arg === "--json") {
            parsed.json = true;

            continue;
        }

        if (arg === "--api-key" || arg === "--key" || arg === "--token") {
            throw new CliUsageError(
                "API keys are not accepted as arguments. Use --api-key-env NAME and export NAME in the environment.",
            );
        }

        const value = (): string => {
            const next = argv[++index];

            if (next === undefined) {
                throw new CliUsageError(`${arg} needs a value.`);
            }

            return next;
        };

        if (arg === "--base-url") {
            parsed.baseUrl = value();
        } else if (arg === "--model") {
            parsed.model = value();
        } else if (arg === "--api-key-env") {
            const name = value();

            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
                throw new CliUsageError("--api-key-env must be an environment variable name.");
            }

            parsed.apiKeyEnv = name;
            parsed.explicitApiKeyEnv = true;
        } else if (arg === "--timeout-ms") {
            parsed.timeoutMs = parseInteger("--timeout-ms", value(), 1, 3_600_000);
        } else if (arg === "--concurrency") {
            parsed.concurrency = parseInteger("--concurrency", value(), 1, 16);
        } else if (arg === "--retries") {
            parsed.retries = parseInteger("--retries", value(), 0, 5);
        } else if (arg === "--min-score") {
            parsed.minScore = parseScore(value());
        } else if (arg === "--max-tokens") {
            parsed.maxTokens = parseInteger("--max-tokens", value(), 1, 1_000_000);
        } else {
            throw new CliUsageError(`Unknown option: ${arg}. Run with --help to see the options.`);
        }
    }

    return parsed;
}

/** Turn parsed flags plus the process environment into a validated runner configuration. */
export function resolveConfig(
    parsed: ParsedCli,
    env: Record<string, string | undefined>,
): ConformanceConfig {
    if (parsed.baseUrl === undefined || parsed.baseUrl.trim() === "") {
        throw new CliUsageError("Missing --base-url URL.");
    }

    if (parsed.model === undefined || parsed.model.trim() === "") {
        throw new CliUsageError("Missing --model MODEL.");
    }

    const model = parsed.model.trim();

    if (model.length > 200) {
        throw new CliUsageError("--model is too long.");
    }

    let baseUrl: string;

    try {
        baseUrl = normalizeBaseUrl(parsed.baseUrl);
    } catch (error) {
        throw new CliUsageError(errorMessage(error));
    }

    const rawKey = env[parsed.apiKeyEnv];
    const apiKey = rawKey === undefined || rawKey.trim() === "" ? undefined : rawKey.trim();

    if (apiKey === undefined && parsed.explicitApiKeyEnv) {
        throw new CliUsageError(
            `Environment variable ${parsed.apiKeyEnv} is not set; export it or omit --api-key-env.`,
        );
    }

    return {
        baseUrl,
        model,
        ...(apiKey === undefined ? {} : { apiKey }),
        timeoutMs: parsed.timeoutMs,
        concurrency: parsed.concurrency,
        retries: parsed.retries,
        stream: parsed.stream,
        thinking: parsed.thinking,
        ...(parsed.maxTokens === undefined ? {} : { maxTokens: parsed.maxTokens }),
        ...(parsed.minScore === undefined ? {} : { minScore: parsed.minScore }),
    };
}

export interface CliIo {
    stdout(text: string): void;
    stderr(text: string): void;
    env?: Record<string, string | undefined>;
}

/** Run the CLI against real streams and return its exit code. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
    let parsed: ParsedCli;

    try {
        parsed = parseCliArgs(argv);
    } catch (error) {
        io.stderr(`${errorMessage(error)}\n`);

        return 2;
    }

    if (parsed.help) {
        io.stdout(HELP);

        return 0;
    }

    let config: ConformanceConfig;

    try {
        config = resolveConfig(parsed, io.env ?? process.env);
    } catch (error) {
        io.stderr(`${errorMessage(error)}\nRun with --help to see the options.\n`);

        return 2;
    }

    let report: ConformanceReport;

    try {
        report = await runConformance(config);
    } catch (error) {
        io.stderr(`Conformance run failed: ${errorMessage(error)}\n`);

        return 2;
    }

    io.stdout(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));

    return report.summary.meetsThreshold === false ? 1 : 0;
}
