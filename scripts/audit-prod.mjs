// Fails when `npm audit --omit=dev` reports a high or critical production dependency finding.
// Advisories reviewed and accepted stay listed in ALLOWED with why and when they were reviewed. Everything else
// blocks the build, including a finding that moves from moderate to high.
import { spawnSync } from "node:child_process";

const ALLOWED = new Map([
    // ["https://github.com/advisories/GHSA-...", "why it is accepted here (YYYY-MM-DD)"],
]);

const run = spawnSync("npm", ["audit", "--omit=dev", "--json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
});
let report;

try {
    report = JSON.parse(run.stdout || run.stderr);
} catch {
    console.error("npm audit did not return JSON. Check the registry connection.");
    process.exit(1);
}

if (report.error !== undefined) {
    console.error(
        `npm audit failed: ${report.error.summary ?? report.error.code ?? "unknown error"}`,
    );
    process.exit(1);
}

const blocking = new Map();
let found = 0;

for (const [name, vulnerability] of Object.entries(report.vulnerabilities ?? {})) {
    for (const advisory of vulnerability.via ?? []) {
        if (typeof advisory !== "object") {
            continue;
        }

        const severity = advisory.severity ?? vulnerability.severity;

        if (severity !== "high" && severity !== "critical") {
            continue;
        }

        found++;
        const key = advisory.url ?? `npm source ${String(advisory.source ?? name)}`;

        if (!ALLOWED.has(key) && !blocking.has(key)) {
            blocking.set(key, {
                key,
                severity,
                title: advisory.title ?? advisory.name ?? name,
            });
        }
    }
}

const counts = report.metadata?.vulnerabilities ?? {};

if (found === 0 && (counts.high ?? 0) + (counts.critical ?? 0) > 0) {
    blocking.set("npm audit", {
        key: "npm audit",
        severity: "high or critical",
        title: "findings were not advisories in the JSON output",
    });
}

if (blocking.size > 0) {
    console.error("Production dependency audit failed:");

    for (const finding of blocking.values()) {
        console.error(`  ${finding.severity}: ${finding.key}: ${String(finding.title)}`);
    }

    console.error(
        "Fix the finding, or add a reviewed advisory to ALLOWED in scripts/audit-prod.mjs with a reason and date.",
    );
    process.exit(1);
}

console.log(
    `Production dependency audit passed (${String(counts.high ?? 0)} high, ${String(counts.critical ?? 0)} critical, ${String(counts.moderate ?? 0)} moderate, ${String(counts.low ?? 0)} low).`,
);
