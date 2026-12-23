/**
 * Inspect the model profile table and the profile selected for a model, without starting a server, loading a
 * model, or contacting a provider. Reads the data folder's `profiles/*.json`, `models.json` metadata, and the
 * built-in table, and prints JSON with the selection, its reason and facts, the profile settings, and warnings.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveDataDir } from "../env.ts";
import { type Metadata, Profiles } from "./store.ts";

const USAGE = `Usage: node src/server/profiles/cli.ts [options]

  --model SPEC             provider/modelId (or bare model id) to inspect
  --data-dir DIR           data folder (default: HADAL_DIR, else ~/.hadal)
  --agent-dir DIR          Pi agent folder with models.json (default: PI_CODING_AGENT_DIR, else ~/.pi/agent)
  --architecture TEXT      explicit architecture fact (as if engine metadata gave it)
  --experts N              explicit expert count (0 is dense)
  --context-window N       explicit context window in tokens
  -h, --help               show this help

Without --model, lists the profile names and the default profile.`;

function fail(message: string): never {
    process.stderr.write(`${message}\n`);
    process.exit(2);
}

function numberArg(value: string | undefined, flag: string, allowZero: boolean): number {
    if (value === undefined) {
        fail(`${flag} needs a value.`);
    }

    const parsed = Number(value);

    if (!Number.isSafeInteger(parsed) || parsed < (allowZero ? 0 : 1)) {
        fail(`${flag} must be a whole number${allowZero ? " of at least 0" : " of at least 1"}.`);
    }

    return parsed;
}

const args = process.argv.slice(2);
let model: string | undefined;
let dataDir = resolveDataDir();
let agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const extra: Metadata = {};

for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;

    if (arg === "-h" || arg === "--help") {
        process.stdout.write(`${USAGE}\n`);
        process.exit(0);
    }

    if (arg === "--model") {
        model = args[++index];

        if (model === undefined || model.trim() === "") {
            fail("--model needs a provider/modelId.");
        }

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

    if (arg === "--agent-dir") {
        const value = args[++index];

        if (value === undefined || value === "") {
            fail("--agent-dir needs a folder.");
        }

        agentDir = value;
        continue;
    }

    if (arg === "--architecture") {
        const value = args[++index];

        if (value === undefined || value.trim() === "") {
            fail("--architecture needs text.");
        }

        extra.architecture = value.trim();
        continue;
    }

    if (arg === "--experts") {
        extra.experts = numberArg(args[++index], "--experts", true);
        continue;
    }

    if (arg === "--context-window") {
        extra.contextWindow = numberArg(args[++index], "--context-window", false);
        continue;
    }

    fail(`Unknown option ${arg}.\n\n${USAGE}`);
}

const warnings: string[] = [];
const profiles = new Profiles({
    dataDir,
    agentDir,
    warn: (line) => warnings.push(line),
});

if (model === undefined) {
    const listed = profiles.names();

    process.stdout.write(
        `${JSON.stringify(
            {
                profiles: listed,
                default: profiles.profile("default"),
                warnings: [...new Set([...warnings, ...profiles.warnings()])],
            },
            null,
            2,
        )}\n`,
    );
} else {
    const selected = profiles.selectForSpec(model.trim(), extra);

    process.stdout.write(
        `${JSON.stringify(
            {
                model: model.trim(),
                profile: selected.name,
                source: selected.source,
                reason: selected.reason,
                facts: selected.facts,
                settings: selected.profile,
                warnings: [...new Set([...warnings, ...profiles.warnings()])],
            },
            null,
            2,
        )}\n`,
    );
}
