/**
 * The endpoint registry's command line: `hadal endpoints [list|check] [--json]`. Reads `<data folder>/endpoints.json`
 * strictly and prints safe summaries without resolving keys or contacting an endpoint. `check --probe` runs bounded
 * health checks and `/models` discovery for each configured endpoint; without `--probe`, `check` is local only.
 */
import { basename } from "node:path";
import { resolveDataDir } from "../env.ts";
import {
    endpointsFilePath,
    endpointSummary,
    keySourceLabel,
    loadEndpointsConfigFile,
} from "./config.ts";
import { EndpointRegistry } from "./registry.ts";

const USAGE = `Usage: hadal endpoints [list|check] [options]

Commands:
  list                 List configured endpoints without contacting them (default)
  check                Validate endpoints.json; with --probe, check health and discover models

Options:
  --json               Print stable JSON for automation
  --data-dir DIR       Data folder (default: HADAL_DIR, else ~/.hadal)
  --file PATH          Config file (default: <data-dir>/endpoints.json)
  --probe              check: contact each endpoint with its health timeout and /models discovery
  -h, --help           Show this help

No resolved key is ever printed. Key references appear as none, env:NAME, or command.`;

function fail(message: string): never {
    process.stderr.write(`${message}\n`);
    process.exit(2);
}

const args = process.argv.slice(2);
let command = "";
let dataDir = resolveDataDir();
let file: string | undefined;
let json = false;
let probe = false;

for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    if (arg === "-h" || arg === "--help") {
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
    }

    if (arg === "--json") {
        json = true;
        continue;
    }

    if (arg === "--probe") {
        probe = true;
        continue;
    }

    if (arg === "--data-dir") {
        const value = args[++index];

        if (value === undefined || value === "") {
            fail("--data-dir needs a folder.");
        }

        dataDir = value;
        continue;
    }

    if (arg === "--file") {
        const value = args[++index];

        if (value === undefined || value === "") {
            fail("--file needs a path.");
        }

        file = value;
        continue;
    }

    if (arg.startsWith("-")) {
        fail(`Unknown option ${arg}.\n\n${USAGE}`);
    }

    if (command === "") {
        command = arg;
        continue;
    }

    fail(`Unexpected argument ${arg}.\n\n${USAGE}`);
}

if (command === "") {
    command = "list";
}

if (command !== "list" && command !== "check") {
    fail(`Unknown endpoints command ${command}.\n\n${USAGE}`);
}

const configFile = file ?? endpointsFilePath(dataDir);
let config;

try {
    config = loadEndpointsConfigFile(configFile);
} catch (error) {
    fail(error instanceof Error ? error.message : String(error));
}

const summaries = config.endpoints.map((endpoint) => endpointSummary(endpoint));

if (command === "list" || !probe) {
    if (json) {
        const payload =
            command === "list"
                ? {
                      ok: true,
                      schemaVersion: config.schemaVersion,
                      file: configFile,
                      endpoints: summaries,
                  }
                : {
                      ok: true,
                      schemaVersion: config.schemaVersion,
                      file: configFile,
                      checked: summaries.length,
                      endpoints: config.endpoints.map((endpoint) => ({
                          name: endpoint.name,
                          baseUrl: endpoint.baseUrl,
                          locality: endpoint.locality,
                          keySource: keySourceLabel(endpoint.key),
                          models: [...endpoint.models],
                          state: "configured",
                      })),
                  };

        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        process.exit(0);
    }

    if (command === "list") {
        if (summaries.length === 0) {
            process.stdout.write(`No endpoints configured in ${basename(configFile)}.\n`);
        } else {
            for (const endpoint of summaries) {
                const models =
                    endpoint.models.length === 0 ? "(discover)" : endpoint.models.join(",");

                process.stdout.write(
                    `${endpoint.name}\t${endpoint.baseUrl}\t${endpoint.locality}\tconcurrency=${String(endpoint.concurrency)}\tkey=${endpoint.keySource}\tmodels=${models}\n`,
                );
            }
        }
    } else {
        process.stdout.write(
            `ok: ${String(summaries.length)} endpoint(s) in ${basename(configFile)}.\n`,
        );
    }

    process.exit(0);
}

// check --probe: bounded probes, no timers, no provider registration.
const registry = new EndpointRegistry({ file: configFile });

registry.configure(config);

let status;

try {
    status = await registry.refresh({ health: true, discover: true, berth: true, adapters: true });
} catch (error) {
    fail(error instanceof Error ? error.message : "Endpoint check failed.");
}

const ok =
    status.configError === undefined &&
    status.endpoints.every((endpoint) => endpoint.state === "healthy");

registry.close();

if (json) {
    process.stdout.write(
        `${JSON.stringify(
            {
                ok,
                schemaVersion: status.schemaVersion,
                file: configFile,
                checked: status.endpoints.length,
                endpoints: status.endpoints.map((endpoint) => ({
                    name: endpoint.name,
                    state: endpoint.state,
                    healthy: endpoint.state === "healthy",
                    ...(endpoint.reason === undefined ? {} : { reason: endpoint.reason }),
                    models: endpoint.models,
                    configuredModels: endpoint.configuredModels,
                    discoveredModels: endpoint.discoveredModels,
                    ...(endpoint.discoveryError === undefined
                        ? {}
                        : { discoveryError: endpoint.discoveryError }),
                    inFlight: endpoint.inFlight,
                    queued: endpoint.queued,
                    waitEstimateMs: endpoint.waitEstimateMs,
                    ...(endpoint.berth === undefined ? {} : { berth: endpoint.berth }),
                })),
                adapters: status.adapters,
            },
            null,
            2,
        )}\n`,
    );
} else {
    for (const endpoint of status.endpoints) {
        const reason = endpoint.reason === undefined ? "" : ` (${endpoint.reason})`;

        process.stdout.write(
            `${endpoint.name}\t${endpoint.state}${reason}\tmodels=${endpoint.models.join(",") || "-"}\n`,
        );
    }

    process.stdout.write(
        `${ok ? "ok" : "failed"}: ${String(status.endpoints.length)} endpoint(s).\n`,
    );
}

process.exit(ok ? 0 : 1);
