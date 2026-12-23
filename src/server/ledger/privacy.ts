/**
 * Error signatures, task kinds, and redaction for the run ledger. Nothing the ledger stores is prompt or message
 * text: errors are reduced to a bounded, secret-redacted signature, and private conversations keep only a hash of it.
 */
import { createHash } from "node:crypto";

export type ErrorKind =
    | "invalid_arguments"
    | "tool_unavailable"
    | "blocked"
    | "interrupted"
    | "aborted"
    | "timeout"
    | "permission"
    | "not_found"
    | "command_failed"
    | "model_error"
    | "network"
    | "rate_limit"
    | "parse_error"
    | "unknown";

const MAX_SIGNATURE = 240;

/** Remove common credential shapes and URL query/userinfo from text that may be logged or stored. */
export function redact(text: string): string {
    let out = text;

    out = out.replace(/\b(?:https?|ftp):\/\/[^\s)'"`]+/gi, (raw) => {
        try {
            const url = new URL(raw);

            url.search = "";
            url.hash = "";
            url.username = "";
            url.password = "";

            return url.toString();
        } catch {
            return "[url]";
        }
    });
    out = out.replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b/g, "[redacted]");
    out = out.replace(/\bgh[pousr]_[A-Za-z0-9_]{6,}\b/g, "[redacted]");
    out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{6,}\b/g, "[redacted]");
    out = out.replace(/\bxox[abprs]-[A-Za-z0-9-]{6,}\b/g, "[redacted]");
    out = out.replace(/\b(?:AKIA|ASIA)[0-9A-Z]{12,}\b/g, "[redacted]");
    out = out.replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[redacted]");
    out = out.replace(
        /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
        "[redacted]",
    );
    out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{8,}=*/gi, "$1 [redacted]");
    out = out.replace(
        /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|secret|password|passwd|authorization|cookie|set-cookie)(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
        "$1$2[redacted]",
    );
    // Opaque long tokens that mix letters and digits, such as base64 keys or session tokens.
    out = out.replace(/\b[A-Za-z0-9_-]{32,}\b/g, (match) =>
        /[0-9]/.test(match) && /[A-Za-z]/.test(match) ? "[redacted]" : match,
    );

    return out;
}

/** A compact, stable signature and broad kind for an error line or tool failure. */
export function errorSignature(text: string | undefined | null): {
    signature: string;
    kind: ErrorKind;
} {
    const kind = classifyErrorKind(text ?? "");

    if (typeof text !== "string" || text.trim() === "") {
        return { signature: "unknown", kind };
    }

    const first =
        text
            .replace(/\r/g, "\n")
            .split("\n")
            .map((line) => line.trim())
            .find((line) => line.length > 0) ?? "";
    let signature = redact(first);

    signature = signature
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
        .replace(/\b(?:0x)?[0-9a-f]{12,}\b/gi, "<hex>")
        .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.+-]+Z?\b/g, "<time>")
        .replace(/\b(line|col|column|offset)\s+\d+/gi, "$1 <n>")
        .replace(/\b\d+\s*(?:ms|s|sec|secs|seconds?|minutes?)\b/gi, "<dur>")
        .replace(/\b\d{5,}\b/g, "<n>")
        .replace(/\/home\/[^/\s]+/g, "~")
        .replace(/\/Users\/[^/\s]+/g, "~")
        .replace(/\/tmp\/[^\s:)'"`]+/g, "/tmp/<path>")
        .replace(/(^|[\s:'"`(=])(?:~\/|\/)[A-Za-z0-9._\-/]+/g, "$1<path>")
        .replace(/\s+/g, " ")
        .trim();

    if (signature === "") {
        signature = "unknown";
    }

    if (signature.length > MAX_SIGNATURE) {
        signature = `${signature.slice(0, MAX_SIGNATURE - 1)}…`;
    }

    return { signature, kind };
}

/** Broad error kind from diagnostics codes or words in the error text. */
export function classifyErrorKind(text: string, code?: string): ErrorKind {
    const codeLower = (code ?? "").toLowerCase();
    const lower = text.toLowerCase();

    if (codeLower === "invalid_arguments" || codeLower === "invalid_park") {
        return "invalid_arguments";
    }

    if (codeLower === "tool_unavailable") {
        return "tool_unavailable";
    }

    if (codeLower === "blocked") {
        return "blocked";
    }

    if (codeLower === "interrupted" || codeLower === "restart_limit") {
        return "interrupted";
    }

    if (codeLower === "aborted") {
        return "aborted";
    }

    if (codeLower === "exit_code") {
        return "command_failed";
    }

    if (codeLower === "default_timeout") {
        return "timeout";
    }

    if (
        /\binvalid arguments?\b|\bjson\b|\bparse\b|\bunexpected token\b|\bvalidation\b|\bschema\b/.test(
            lower,
        )
    ) {
        return "invalid_arguments";
    }

    if (/not offered|tool .* unavailable|unknown tool|no such tool/.test(lower)) {
        return "tool_unavailable";
    }

    if (/timed out|timeout|deadline exceeded/.test(lower)) {
        return "timeout";
    }

    if (/permission denied|eacces|eperm|not permitted|forbidden/.test(lower)) {
        return "permission";
    }

    if (/not found|enoent|no such file|does not exist/.test(lower)) {
        return "not_found";
    }

    if (/rate limit|too many requests|429|quota/.test(lower)) {
        return "rate_limit";
    }

    if (/econn|enotfound|network|fetch failed|socket|dns|connect/.test(lower)) {
        return "network";
    }

    if (/command exited with code|exit code|exit status/.test(lower)) {
        return "command_failed";
    }

    if (/api error|model error|provider|overloaded|invalid request/.test(lower)) {
        return "model_error";
    }

    if (/blocked|denied|approval/.test(lower)) {
        return "blocked";
    }

    return "unknown";
}

/** A private conversation's error is stored only as a hash, so its text never enters the ledger. */
export function privateSignature(signature: string): string {
    return `private:${createHash("sha256").update(signature).digest("hex").slice(0, 24)}`;
}

/** Simple, deterministic task kind from the tools a run used. */
export function classifyTaskKind(tools: Iterable<string>): string {
    const names = new Set([...tools].map((tool) => tool.toLowerCase()));

    if (names.has("edit") || names.has("write") || names.has("anchored_edit")) {
        return "edit";
    }

    if (names.has("bash") || names.has("powershell") || names.has("background")) {
        return "shell";
    }

    if (names.has("subagent") || names.has("team")) {
        return "orchestrate";
    }

    if (names.has("browser") || names.has("design_preview")) {
        return "browser";
    }

    if (
        names.has("read") ||
        names.has("grep") ||
        names.has("find") ||
        names.has("ls") ||
        names.has("lsp") ||
        names.has("tool_search")
    ) {
        return "inspect";
    }

    if (names.has("codemode")) {
        return "codemode";
    }

    if (names.has("memory") || names.has("schedule") || names.has("todo") || names.has("goal")) {
        return "manage";
    }

    return "chat";
}

/** Stable short id from bytes or text, used for proposal ids and fingerprints. */
export function shortHash(value: string, length = 12): string {
    return createHash("sha256").update(value).digest("hex").slice(0, length);
}
