// Model discovery reads the provider environment, so a suite must not inherit a developer's cloud credentials. This
// starts a suite in a child process with fake Amazon and Anthropic variables set, and checks the model list the way a
// developer machine would see it: four scripted models, with no Bedrock models from the ambient key.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { clearProviderEnv } from "./provider-env.ts";

const fixture = fileURLToPath(new URL("fixtures/provider-env-models.ts", import.meta.url));

test("clearProviderEnv removes every provider variable and keeps the rest", () => {
    const env: NodeJS.ProcessEnv = {
        AWS_ACCESS_KEY_ID: "fake",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
        PATH: "/bin",
    };

    assert.deepEqual(clearProviderEnv(env).sort(), ["ANTHROPIC_BASE_URL", "AWS_ACCESS_KEY_ID"]);
    assert.equal(env.AWS_ACCESS_KEY_ID, undefined);
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.PATH, "/bin");
});

test("fake AWS_ACCESS_KEY_ID and ANTHROPIC_BASE_URL do not change the model list", () => {
    const run = spawnSync(process.execPath, [fixture], {
        encoding: "utf8",
        env: {
            ...process.env,
            AWS_ACCESS_KEY_ID: "fake-access-key",
            AWS_SECRET_ACCESS_KEY: "fake-secret-key",
            ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
        },
        timeout: 120_000,
    });

    assert.equal(run.status, 0, run.stderr);
    const models = JSON.parse(run.stdout.trim()) as string[];

    assert.deepEqual(models, [
        "faux/faux-1",
        "faux/faux-2",
        "faux/faux-native",
        "faux/faux-vision",
    ]);
});
