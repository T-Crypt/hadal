/**
 * Anchored edits: replace one source line by its text and 12-character trimmed-line hash (as the read tool shows
 * with this style on), instead of by an exact block. The pure engine resolves every anchor against the original
 * text, fails closed on a missing line, duplicate line, wrong hash, overlapping edits or broken JS/TS syntax, and
 * restores the file's BOM and line endings. Ported from aether-harness's line + hash anchors and adapted to
 * HADAL's edit normalization.
 */
import { createHash } from "node:crypto";
import { extname } from "node:path";

export type LineEnding = "\n" | "\r\n";

export interface NormalizedFileText {
    /** A leading UTF-8 byte-order mark, or "". */
    bom: string;
    ending: LineEnding;
    /** LF-only text without the BOM. */
    text: string;
}

/** One line to find (trimmed comparison) and, when given, its 12-character trimmed-line hash. */
export interface Anchor {
    line: string;
    hash?: string;
}

/** One anchored replacement: the anchor and the full new text for that line (may be multi-line). */
export interface AnchoredEdit {
    anchor: Anchor;
    replacement: string;
}

export type ResolveResult =
    { ok: true; index: number; line: string; hash: string } | { ok: false; error: string };

export interface AppliedAnchoredEdit {
    /** Original 0-based line index. */
    index: number;
    line: string;
    replacement: string;
}

export type ApplyAnchoredResult =
    | {
          ok: true;
          /** Final text with its original BOM and line endings. */
          text: string;
          /** New LF-normalized text without a BOM, for diffs. */
          content: string;
          /** Original LF-normalized text without a BOM, for diffs. */
          base: string;
          bom: string;
          ending: LineEnding;
          applied: AppliedAnchoredEdit[];
      }
    | { ok: false; error: string };

export type SyntaxCheck = { ok: true } | { ok: false; error: string };

const SCRIPT_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);

/** Strip a leading UTF-8 BOM, as HADAL's exact edit does. */
export function stripBom(content: string): { bom: string; text: string } {
    return content.startsWith("\uFEFF")
        ? { bom: "\uFEFF", text: content.slice(1) }
        : { bom: "", text: content };
}

/** The file's line ending, first newline decides; LF when it has none. */
export function detectLineEnding(content: string): LineEnding {
    const crlf = content.indexOf("\r\n");
    const lf = content.indexOf("\n");

    if (lf === -1 || crlf === -1) {
        return "\n";
    }

    return crlf < lf ? "\r\n" : "\n";
}

export function normalizeToLF(text: string): string {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export function restoreLineEndings(text: string, ending: LineEnding): string {
    return ending === "\r\n" ? text.replace(/\n/g, "\r\n") : text;
}

/** BOM, line ending, and LF-normalized text, shared by read annotation and anchored edit resolution. */
export function normalizeFileText(raw: string): NormalizedFileText {
    const { bom, text } = stripBom(raw);
    const ending = detectLineEnding(text);

    return { bom, ending, text: normalizeToLF(text) };
}

/** Stable 12-character hash of a line, trimmed the way anchors compare lines. */
export function hashLine(line: string): string {
    return createHash("sha256").update(line.trim()).digest("hex").slice(0, 12);
}

/** Lines of LF-normalized text, without the empty sentinel a trailing newline would add. */
function contentLines(content: string): string[] {
    if (content === "") {
        return [];
    }

    const lines = content.split("\n");

    if (content.endsWith("\n")) {
        lines.pop();
    }

    return lines;
}

function previewLine(line: string): string {
    const trimmed = line.trim();

    return `"${trimmed.length > 60 ? `${trimmed.slice(0, 59)}…` : trimmed}"`;
}

function matchLine(lines: readonly string[], anchor: Anchor, where: string): ResolveResult {
    const hash = anchor.hash;

    if (hash !== undefined && !/^[0-9a-f]{12}$/.test(hash)) {
        return {
            ok: false,
            error: `hash "${hash}" is not 12 lowercase hex characters. Read the file again and copy the 12-character hash shown before the line.`,
        };
    }

    if (/[\r\n]/.test(anchor.line)) {
        return {
            ok: false,
            error: "line must be a single line of text; put multi-line new text in replacement.",
        };
    }

    const needle = anchor.line.trim();

    if (needle === "" && hash === undefined) {
        return {
            ok: false,
            error: "anchor line is empty; give its text or the 12-character hash from the read output.",
        };
    }

    const hits: number[] = [];

    for (let index = 0; index < lines.length; index++) {
        if (lines[index]!.trim() === needle) {
            hits.push(index);
        }
    }

    if (hits.length === 0) {
        return {
            ok: false,
            error: `line ${previewLine(needle)} was not found in ${where}. Read the file again and use a line from its current read output.`,
        };
    }

    const actual = hashLine(needle);

    if (hash !== undefined && hash !== actual) {
        return {
            ok: false,
            error: `hash mismatch for line ${previewLine(needle)} at line ${hits[0]! + 1} in ${where}: the hash given is ${hash}, but the line's hash is ${actual}. The file changed or the hash is stale; read the file again and copy the current hash.`,
        };
    }

    if (hits.length > 1) {
        const shown = hits.slice(0, 5).map((index) => index + 1);
        const more = hits.length > shown.length ? ", …" : "";

        return {
            ok: false,
            error: `duplicate anchor: line ${previewLine(needle)} matches ${hits.length} lines in ${where} (lines ${shown.join(", ")}${more}). An anchor must match exactly one line; choose a line whose text is unique.`,
        };
    }

    const index = hits[0]!;

    return {
        ok: true,
        index,
        line: lines[index]!,
        hash: actual,
    };
}

/** Resolve an anchor against file text after HADAL's BOM and line-ending normalization. */
export function resolveAnchor(fileText: string, anchor: Anchor, where = "the file"): ResolveResult {
    const normalized = normalizeFileText(fileText);

    return matchLine(contentLines(normalized.text), anchor, where);
}

export interface ApplyOptions {
    /** File path or name, for error messages and the JS/TS syntax gate. */
    path?: string;
}

/**
 * Apply line-anchored edits to file text. Pure: never touches disk. Every edit resolves against the original file;
 * unique anchors, matching hashes and disjoint target lines are required. A JS/TS result must pass the syntax gate.
 * BOM and the original line ending (LF or CRLF) are preserved.
 */
export function applyAnchoredEdits(
    fileText: string,
    edits: readonly AnchoredEdit[],
    options: ApplyOptions = {},
): ApplyAnchoredResult {
    if (edits.length === 0) {
        return { ok: false, error: "no edits given; provide at least one anchored edit." };
    }

    const where = options.path ?? "the file";
    const normalized = normalizeFileText(fileText);
    const base = normalized.text;
    const lines = contentLines(base);
    const resolved: { index: number; line: string; replacement: string }[] = [];

    for (let index = 0; index < edits.length; index++) {
        const edit = edits[index]!;
        const result = matchLine(lines, edit.anchor, where);

        if (!result.ok) {
            return { ok: false, error: `edit ${index + 1}: ${result.error}` };
        }

        resolved.push({
            index: result.index,
            line: result.line,
            replacement: normalizeToLF(edit.replacement),
        });
    }

    const seen = new Map<number, number>();

    for (let index = 0; index < resolved.length; index++) {
        const target = resolved[index]!.index;
        const previous = seen.get(target);

        if (previous !== undefined) {
            return {
                ok: false,
                error: `overlapping edits: edits ${previous + 1} and ${index + 1} both target line ${target + 1} in ${where}. Merge them into one replacement for that line.`,
            };
        }

        seen.set(target, index);
    }

    const nextLines = lines.slice();

    for (const edit of [...resolved].sort((a, b) => b.index - a.index)) {
        nextLines.splice(edit.index, 1, ...edit.replacement.split("\n"));
    }

    const trailingNewline = base.endsWith("\n");
    const content = `${nextLines.join("\n")}${trailingNewline ? "\n" : ""}`;
    const applied = [...resolved]
        .sort((a, b) => a.index - b.index)
        .map((edit) => ({
            index: edit.index,
            line: edit.line,
            replacement: edit.replacement,
        }));

    if (options.path !== undefined && isScriptPath(options.path)) {
        const syntax = checkSyntaxJS(content);

        if (!syntax.ok) {
            return {
                ok: false,
                error: `edit would produce invalid JS/TS syntax in ${where}: ${syntax.error}. Nothing was written; fix the replacement and read the file again if you need its current lines.`,
            };
        }
    }

    return {
        ok: true,
        text: `${normalized.bom}${restoreLineEndings(content, normalized.ending)}`,
        content,
        base,
        bom: normalized.bom,
        ending: normalized.ending,
        applied,
    };
}

/** Whether the JS/TS syntax gate applies to this file path. */
export function isScriptPath(path: string): boolean {
    return SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());
}

const REGEX_PREFIX_KEYWORDS = new Set([
    "return",
    "throw",
    "case",
    "delete",
    "void",
    "typeof",
    "new",
    "in",
    "of",
    "instanceof",
    "yield",
    "await",
    "else",
    "do",
    "extends",
    "default",
    "export",
]);

function isIdentStart(char: string): boolean {
    const code = char.charCodeAt(0);

    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        char === "_" ||
        char === "$" ||
        code >= 128
    );
}

function isIdentPart(char: string): boolean {
    const code = char.charCodeAt(0);

    return isIdentStart(char) || (code >= 48 && code <= 57);
}

/**
 * Dependency-free JS/TS syntax gate: brackets (), {}, [] balance outside strings, template literals, comments and
 * regular expressions; strings, templates, comments and regex literals must close. Handles template `${…}` nesting
 * and regex-vs-division context heuristically, so valid code with regex literals or templates is not refused.
 */
export function checkSyntaxJS(text: string): SyntaxCheck {
    const stack: { char: "{" | "(" | "["; line: number; template?: boolean }[] = [];
    const frames: { kind: "code" | "template"; line?: number }[] = [{ kind: "code" }];
    const pairs: Record<string, string> = { "}": "{", ")": "(", "]": "[" };
    let line = 1;
    let index = 0;

    const fail = (error: string): SyntaxCheck => ({ ok: false, error });

    while (index < text.length) {
        const frame = frames[frames.length - 1]!;

        if (frame.kind === "template") {
            const char = text[index]!;

            if (char === "\\") {
                if (text[index + 1] === "\n") {
                    line++;
                } else if (text[index + 1] === "\r") {
                    if (text[index + 2] === "\n") {
                        index++;
                    }

                    line++;
                }

                index += 2;
                continue;
            }

            if (char === "\n") {
                line++;
                index++;
                continue;
            }

            if (char === "\r") {
                if (text[index + 1] === "\n") {
                    index++;
                }

                line++;
                index++;
                continue;
            }

            if (char === "`") {
                frames.pop();
                index++;
                continue;
            }

            if (char === "$" && text[index + 1] === "{") {
                stack.push({ char: "{", line, template: true });
                frames.push({ kind: "code", line });
                index += 2;
                continue;
            }

            index++;
            continue;
        }

        const char = text[index]!;
        const next = text[index + 1];

        // Whitespace and newlines.
        if (char === "\n") {
            line++;
            index++;
            continue;
        }

        if (char === "\r") {
            if (next === "\n") {
                index++;
            }

            line++;
            index++;
            continue;
        }

        if (char === " " || char === "\t" || char === "\f" || char === "\v" || char === "\uFEFF") {
            index++;
            continue;
        }

        // Comments.
        if (char === "/" && next === "/") {
            index += 2;

            while (index < text.length && text[index] !== "\n" && text[index] !== "\r") {
                index++;
            }

            continue;
        }

        if (char === "/" && next === "*") {
            const startLine = line;

            index += 2;

            let closed = false;

            while (index < text.length) {
                if (text[index] === "*" && text[index + 1] === "/") {
                    index += 2;
                    closed = true;
                    break;
                }

                if (text[index] === "\n") {
                    line++;
                } else if (text[index] === "\r") {
                    if (text[index + 1] === "\n") {
                        index++;
                    }

                    line++;
                }

                index++;
            }

            if (!closed) {
                return fail(`unterminated block comment from line ${startLine}`);
            }

            continue;
        }

        // Strings.
        if (char === "'" || char === '"') {
            const quote = char;
            const startLine = line;

            index++;

            let closed = false;

            while (index < text.length) {
                const inner = text[index]!;

                if (inner === "\\") {
                    if (text[index + 1] === "\n") {
                        line++;
                        index += 2;
                        continue;
                    }

                    if (text[index + 1] === "\r") {
                        if (text[index + 2] === "\n") {
                            index++;
                        }

                        line++;
                        index += 2;
                        continue;
                    }

                    index += 2;
                    continue;
                }

                if (inner === quote) {
                    index++;
                    closed = true;
                    break;
                }

                if (inner === "\n" || inner === "\r") {
                    break;
                }

                index++;
            }

            if (!closed) {
                return fail(`unterminated string literal from line ${startLine}`);
            }

            continue;
        }

        if (char === "`") {
            frames.push({ kind: "template", line });
            index++;
            continue;
        }

        // Regular expression literal or division.
        if (char === "/") {
            let previousWasOperand = false;

            for (let before = index - 1; before >= 0; before--) {
                const prev = text[before]!;

                if (prev === " " || prev === "\t" || prev === "\n" || prev === "\r") {
                    continue;
                }

                if (isIdentPart(prev)) {
                    let at = before;

                    while (at > 0 && isIdentPart(text[at - 1]!)) {
                        at--;
                    }

                    previousWasOperand = !REGEX_PREFIX_KEYWORDS.has(text.slice(at, before + 1));
                } else if (prev === ")" || prev === "]" || prev === "/") {
                    previousWasOperand = true;
                } else if (prev === "!") {
                    let beforeBang = before - 1;

                    while (
                        beforeBang >= 0 &&
                        (text[beforeBang] === " " || text[beforeBang] === "\t")
                    ) {
                        beforeBang--;
                    }

                    const prior = beforeBang >= 0 ? text[beforeBang]! : "";
                    let priorIsOperand =
                        prior === ")" ||
                        prior === "]" ||
                        prior === "}" ||
                        prior === '"' ||
                        prior === "'" ||
                        prior === "`";

                    if (isIdentPart(prior)) {
                        let wordStart = beforeBang;

                        while (wordStart > 0 && isIdentPart(text[wordStart - 1]!)) {
                            wordStart--;
                        }

                        priorIsOperand = !REGEX_PREFIX_KEYWORDS.has(
                            text.slice(wordStart, beforeBang + 1),
                        );
                    }

                    previousWasOperand = priorIsOperand;
                } else if (prev === '"' || prev === "'" || prev === "`") {
                    previousWasOperand = true;
                } else {
                    previousWasOperand = false;
                }

                break;
            }

            if (!previousWasOperand) {
                const startLine = line;
                let inClass = false;
                let closed = false;

                index++;

                while (index < text.length) {
                    const inner = text[index]!;

                    if (inner === "\\") {
                        if (text[index + 1] === "\n" || text[index + 1] === "\r") {
                            break;
                        }

                        index += 2;
                        continue;
                    }

                    if (inner === "\n" || inner === "\r") {
                        break;
                    }

                    if (inner === "[") {
                        inClass = true;
                    } else if (inner === "]") {
                        inClass = false;
                    } else if (inner === "/" && !inClass) {
                        index++;
                        closed = true;
                        break;
                    }

                    index++;
                }

                if (!closed) {
                    return fail(`unterminated regular expression from line ${startLine}`);
                }

                while (index < text.length && /[A-Za-z]/.test(text[index]!)) {
                    index++;
                }

                continue;
            }

            index++;
            continue;
        }

        // Identifiers and keywords.
        if (isIdentStart(char)) {
            let end = index + 1;

            while (end < text.length && isIdentPart(text[end]!)) {
                end++;
            }

            index = end;

            continue;
        }

        // Numbers.
        if (char >= "0" && char <= "9") {
            let end = index + 1;

            while (end < text.length && /[0-9A-Za-z_.]/.test(text[end]!)) {
                end++;
            }

            index = end;
            continue;
        }

        // Brackets.
        if (char === "{" || char === "(" || char === "[") {
            stack.push({ char, line });
            index++;
            continue;
        }

        if (char === "}" || char === ")" || char === "]") {
            const top = stack.pop();

            if (top === undefined || top.char !== pairs[char]) {
                return fail(`unmatched '${char}' at line ${line}`);
            }

            index++;

            if (char === "}" && top.template === true) {
                const expression = frames.pop();

                if (expression?.kind !== "code" || frames.length === 0) {
                    return fail(`unbalanced template expression at line ${line}`);
                }
            }

            continue;
        }

        // Postfix ++/-- is followed by an operator, not a regex literal.
        if ((char === "+" && next === "+") || (char === "-" && next === "-")) {
            index += 2;
            continue;
        }

        index++;
    }

    if (frames.length > 1) {
        const open = [...frames].reverse().find((each) => each.kind === "template");

        return fail(
            open?.line === undefined
                ? "unterminated template literal"
                : `unterminated template literal from line ${open.line}`,
        );
    }

    if (stack.length > 0) {
        const top = stack[stack.length - 1]!;

        return fail(`unclosed '${top.char}' from line ${top.line}`);
    }

    return { ok: true };
}

/** A line diff in HADAL's edit-card format (`+N text`, `-N text`, ` N text`), from the anchored edits applied. */
export function generateAnchoredDiff(
    path: string,
    base: string,
    content: string,
    applied: readonly AppliedAnchoredEdit[],
    contextLines = 4,
): { diff: string; patch: string; firstChangedLine?: number } {
    const oldLines = contentLines(base);
    const newLines = contentLines(content);
    const width = String(Math.max(oldLines.length, newLines.length, 1)).length;
    const pad = (number: number) => String(number).padStart(width, " ");
    const changes = applied
        .map((edit) => ({
            index: edit.index,
            newLines: edit.replacement.split("\n"),
        }))
        .sort((a, b) => a.index - b.index);
    const byIndex = new Map(changes.map((change) => [change.index, change]));
    const deltaBefore = (index: number) =>
        changes
            .filter((change) => change.index < index)
            .reduce((sum, change) => sum + change.newLines.length - 1, 0);
    const hunks: { start: number; end: number }[] = [];

    for (const change of changes) {
        const start = Math.max(0, change.index - contextLines);
        const end = Math.min(oldLines.length, change.index + 1 + contextLines);
        const last = hunks[hunks.length - 1];

        if (last !== undefined && start <= last.end) {
            last.end = Math.max(last.end, end);
        } else {
            hunks.push({ start, end });
        }
    }

    const diffLines: string[] = [];
    const patchLines: string[] = [`--- ${path}`, `+++ ${path}`];

    for (let hunkIndex = 0; hunkIndex < hunks.length; hunkIndex++) {
        const hunk = hunks[hunkIndex]!;

        if (hunkIndex > 0) {
            diffLines.push(` ${"".padStart(width, " ")} ...`);
        }

        const oldCount = hunk.end - hunk.start;
        const newStart = hunk.start + 1 + deltaBefore(hunk.start);
        const newCount = oldCount + deltaBefore(hunk.end) - deltaBefore(hunk.start);

        patchLines.push(`@@ -${hunk.start + 1},${oldCount} +${newStart},${newCount} @@`);

        let oldNumber = hunk.start + 1;
        let newNumber = newStart;

        for (let lineIndex = hunk.start; lineIndex < hunk.end; lineIndex++) {
            const change = byIndex.get(lineIndex);

            if (change !== undefined) {
                diffLines.push(`-${pad(oldNumber)} ${oldLines[lineIndex] ?? ""}`);
                patchLines.push(`-${oldLines[lineIndex] ?? ""}`);
                oldNumber++;

                for (const added of change.newLines) {
                    diffLines.push(`+${pad(newNumber)} ${added}`);
                    patchLines.push(`+${added}`);
                    newNumber++;
                }
            } else {
                const text = oldLines[lineIndex] ?? "";

                diffLines.push(` ${pad(oldNumber)} ${text}`);
                patchLines.push(` ${text}`);
                oldNumber++;
                newNumber++;
            }
        }
    }

    const first = changes[0];

    return {
        diff: diffLines.join("\n"),
        patch: `${patchLines.join("\n")}\n`,
        ...(first === undefined ? {} : { firstChangedLine: first.index + 1 }),
    };
}
