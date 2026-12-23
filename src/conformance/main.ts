/**
 * Entry point for the tool-call conformance CLI: `node src/conformance/main.ts --base-url URL --model MODEL`. The
 * reusable runner lives in `runner.ts` and the CLI parsing in `cli.ts`.
 */
import { runCli } from "./cli.ts";

const code = await runCli(process.argv.slice(2), {
    stdout: (text) => {
        process.stdout.write(text);
    },
    stderr: (text) => {
        process.stderr.write(text);
    },
    env: process.env,
});

process.exitCode = code;
