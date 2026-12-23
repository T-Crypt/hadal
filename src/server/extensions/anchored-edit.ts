/**
 * Anchored edits: an optional edit style that replaces one file line by its text and 12-character trimmed-line hash
 * (shown by read as `LINE#HASH|TEXT`) instead of exact text blocks, with unique resolution, overlap refusal, and a
 * JS/TS syntax gate before one atomic write. Exact text stays the default; turning the module off restores it.
 */
import type { Context } from "@earendil-works/chord/context";
import { arr, obj, str } from "@earendil-works/pi-schema";
import {
    defineExtension,
    type ToolRegistration,
    type ToolExecutionApi,
    type ToolExecutionResult,
    wrapTool,
} from "@earendil-works/pi-durable";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { applyAnchoredEdits, generateAnchoredDiff, hashLine } from "../anchored-edit.ts";
import type { ExtensionWeb, HadalHost } from "../host.ts";
import { repairToolArguments } from "../tool-repair.ts";

export const ANCHORED_EDIT_MODULE = "anchored-edit";
export const EDIT_STYLE_SETTING = "style";
export const EDIT_STYLES = ["exact", "anchored"] as const;
export type EditStyle = (typeof EDIT_STYLES)[number];

/** The style a stored setting value asks for; anything else is the default, exact text. */
export function editStyle(value: unknown): EditStyle {
    return value === "anchored" ? "anchored" : "exact";
}

/** What read's description adds in anchored mode: the line format every anchored edit copies from. */
export const ANCHORED_READ_NOTE =
    " Anchored edit style is on: each line is shown as `LINE#HASH|TEXT` (LINE is its 1-based line number, HASH is the 12-character hash of the trimmed line, TEXT is the line). In edit, pass TEXT as line and HASH as hash.";

export const ANCHORED_EDIT_DESCRIPTION =
    "Edit a single file using anchored line replacements. Each edits[] entry needs line (the source line text to find, compared trimmed), hash (the 12-character hash of that trimmed line shown by read as LINE#HASH|TEXT), and replacement (the full new text for that line; it may span lines with \\n). Each anchor must match exactly one line of the original file with that hash; a missing, duplicate, or stale line or hash is refused with nothing written, so read the file again for its current lines and hashes. Edits must target different lines; all resolve against the original file before one write. A JS/TS result must pass a syntax check before writing.";

const STYLE_DESCRIPTION =
    "Exact text: edit replaces by unique oldText/newText and read shows plain text (default). Anchored: edit replaces one line by line, hash, and replacement, and read shows LINE#HASH|TEXT for the 12-character trimmed-line hash.";

/** What read's description adds while a profile may select anchored edits. */
const HYBRID_READ_NOTE =
    " When anchored edit style is active for this session, each line is shown as `LINE#HASH|TEXT` (LINE is its 1-based line number, HASH is the 12-character hash of the trimmed line, TEXT is the line); in edit, pass TEXT as line and HASH as hash.";

/** What edit's description adds while a profile may select anchored edits. */
const HYBRID_EDIT_NOTE =
    " When anchored edit style is active for this session (read shows each line as LINE#HASH|TEXT), send edits[] entries with line (the source line text), hash (the 12-character hash shown by read), and replacement (the full new text for that line; it may span lines with \\n), not oldText/newText. Each anchor must match exactly one line of the original file with that hash; a missing, duplicate, or stale line or hash is refused with nothing written. A JS/TS result must pass a syntax check before writing.";

const anchoredEditSchema = obj(
    {
        path: str({ description: "Path to the file to edit (relative or absolute)" }),
        edits: arr(
            obj(
                {
                    line: str({
                        description:
                            "The source line text to find, compared trimmed; one line only.",
                    }),
                    hash: str({
                        description:
                            "The 12-character hash of that trimmed line, from read's LINE#HASH|TEXT prefix.",
                    }),
                    replacement: str({
                        description:
                            "Full new text for the anchored line; may be multi-line with \\n.",
                    }),
                },
                { open: true },
            ),
            {
                description:
                    "One or more anchored line replacements, matched against the original file. No two may target the same line.",
            },
        ),
    },
    { open: true },
);

/**
 * Read output in anchored mode: every shown line becomes `LINE#HASH|TEXT`, using the same BOM/LF normalization and
 * trimmed-line hash as the edit engine. Read's truncation remarks and diagnostics stay as they were.
 */
export function annotateAnchoredRead(text: string, startLine = 1): string {
    if (text === "") {
        return text;
    }

    const trailing = /(?:\r\n|\r|\n)$/.test(text);
    const body = trailing ? text.replace(/(?:\r\n|\r|\n)$/, "") : text;
    const lines = body.split(/\r\n|\r|\n/);
    const shown = lines.map((line, index) => `${startLine + index}#${hashLine(line)}|${line}`);

    return `${shown.join("\n")}${trailing ? "\n" : ""}`;
}

function readStartLine(args: unknown): number {
    const offset = (args as { offset?: unknown } | null)?.offset;

    if (typeof offset !== "number" || !Number.isFinite(offset) || offset <= 0) {
        return 1;
    }

    return Math.max(1, Math.trunc(offset));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonContainer(text: string): unknown {
    const trimmed = text.trim();

    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
        return undefined;
    }

    try {
        return JSON.parse(trimmed) as unknown;
    } catch {
        return undefined;
    }
}

/**
 * Repair the anchored edit shapes models commonly send wrong (whole arguments or edits as a JSON string, one edit
 * object where a list belongs), then let `repairToolArguments` mend nested containers. Pure and non-mutating.
 */
export function prepareAnchoredEditArguments(args: unknown, schema: unknown): unknown {
    let value = args;

    if (typeof value === "string") {
        value = parseJsonContainer(value) ?? value;
    }

    if (isRecord(value)) {
        const copy = { ...value };

        if (typeof copy.edits === "string") {
            const parsed = parseJsonContainer(copy.edits);

            if (parsed !== undefined) {
                copy.edits = parsed;
            }
        }

        if (isRecord(copy.edits)) {
            copy.edits = [copy.edits];
        }

        if (Array.isArray(copy.edits)) {
            copy.edits = copy.edits.map((entry) => {
                if (typeof entry !== "string") {
                    return entry;
                }

                return parseJsonContainer(entry) ?? entry;
            });
        }

        value = copy;
    }

    return repairToolArguments(value, schema);
}

interface AnchoredEditInput {
    path: string;
    edits: { line: string; hash: string; replacement: string }[];
}

/** Validate anchored edit arguments and give a model-readable error instead of guessing. */
export function validateAnchoredEditInput(raw: unknown): AnchoredEditInput | string {
    if (!isRecord(raw)) {
        return "edit needs an object with path and edits";
    }

    if (typeof raw.path !== "string" || raw.path === "") {
        return "edit needs a non-empty string path";
    }

    if (!Array.isArray(raw.edits) || raw.edits.length === 0) {
        return "edit needs edits: a non-empty list of {line, hash, replacement} anchored edits (read the file first for its line hashes)";
    }

    const edits: AnchoredEditInput["edits"] = [];

    for (let index = 0; index < raw.edits.length; index++) {
        const entry = raw.edits[index];

        if (!isRecord(entry)) {
            return `edits[${index}] must be an object with line, hash, and replacement`;
        }

        if (typeof entry.line !== "string" || typeof entry.replacement !== "string") {
            return `edits[${index}] needs string line and replacement (and hash)`;
        }

        if (typeof entry.hash !== "string" || entry.hash === "") {
            return `edits[${index}].hash is missing; read the file again and copy the 12-character hash shown before the line`;
        }

        edits.push({ line: entry.line, hash: entry.hash, replacement: entry.replacement });
    }

    return { path: raw.path, edits };
}

/** Whether an argument shape carries anchored edit entries (line, hash or replacement) rather than exact ones. */
function looksAnchoredEditArguments(raw: unknown): boolean {
    let value = raw;

    if (typeof value === "string") {
        value = parseJsonContainer(value) ?? value;
    }

    if (!isRecord(value)) {
        return false;
    }

    let edits: unknown = value.edits;

    if (typeof edits === "string") {
        edits = parseJsonContainer(edits) ?? edits;
    }

    if (isRecord(edits)) {
        edits = [edits];
    }

    if (!Array.isArray(edits)) {
        return false;
    }

    return edits.some((entry) => {
        const item = typeof entry === "string" ? parseJsonContainer(entry) : entry;

        return isRecord(item) && ("line" in item || "hash" in item || "replacement" in item);
    });
}

/** Whether an argument shape carries exact edit entries (oldText or newText). */
function looksExactEditArguments(raw: unknown): boolean {
    let value = raw;

    if (typeof value === "string") {
        value = parseJsonContainer(value) ?? value;
    }

    if (!isRecord(value)) {
        return false;
    }

    if (typeof value.oldText === "string" || typeof value.newText === "string") {
        return true;
    }

    let edits: unknown = value.edits;

    if (typeof edits === "string") {
        edits = parseJsonContainer(edits) ?? edits;
    }

    if (isRecord(edits)) {
        edits = [edits];
    }

    if (!Array.isArray(edits)) {
        return false;
    }

    return edits.some((entry) => {
        const item = typeof entry === "string" ? parseJsonContainer(entry) : entry;

        return isRecord(item) && ("oldText" in item || "newText" in item);
    });
}

/** The effective style for one call: explicit module setting, else the conversation model's profile, else exact. */
async function effectiveStyle(
    host: HadalHost,
    web: ExtensionWeb,
    api: ToolExecutionApi,
    context: Context,
): Promise<EditStyle> {
    if (typeof web.settingSet === "function" && web.settingSet(EDIT_STYLE_SETTING)) {
        return editStyle(web.setting(EDIT_STYLE_SETTING));
    }

    const ref = (await api.agent(context)).model;

    if (ref === undefined) {
        return editStyle(web.setting(EDIT_STYLE_SETTING));
    }

    const profile = host.profileFor(`${ref.provider}/${ref.modelId}`).profile;

    return editStyle(profile.editStyle ?? web.setting(EDIT_STYLE_SETTING));
}

function displayPath(path: string): string {
    const normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");

    return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

function fileError(path: string, error: { code: string }): Error {
    return new Error(`Could not edit file: ${path}. Error code: ${error.code}.`);
}

/** Serialize anchored edits of one file in this process, like Pi Durable's edit/write queue. */
const queues = new Map<string, Promise<void>>();

async function serialized<T>(key: string, run: () => Promise<T>): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
        release = resolve;
    });
    const tail = previous.then(() => current);

    queues.set(key, tail);
    await previous;

    try {
        return await run();
    } finally {
        release();

        if (queues.get(key) === tail) {
            queues.delete(key);
        }
    }
}

async function anchoredEdit(
    input: AnchoredEditInput,
    api: ToolExecutionApi,
    context: Context,
): Promise<ToolExecutionResult> {
    const env = api.env;

    if (env === undefined) {
        throw new Error("No execution environment is configured");
    }

    const resolved = await env.absolutePath(displayPath(input.path), context);

    if (!resolved.ok) {
        throw fileError(input.path, resolved.error);
    }

    const absolutePath = resolved.value;
    const canonical = await env.canonicalPath(absolutePath, context);
    const key = `${env.id}\0${canonical.ok ? canonical.value : absolutePath}`;

    return serialized(key, async () => {
        if (context.abortSignal?.aborted) {
            throw new Error("Operation aborted");
        }

        const info = await env.fileInfo(absolutePath, context);

        if (!info.ok) {
            throw fileError(input.path, info.error);
        }

        if (info.value.kind !== "file" && info.value.kind !== "symlink") {
            throw new Error(`Could not edit file: ${input.path}. Path is not a file.`);
        }

        const read = await env.readTextFile(absolutePath, context);

        if (!read.ok) {
            throw fileError(input.path, read.error);
        }

        if (context.abortSignal?.aborted) {
            throw new Error("Operation aborted");
        }

        const result = applyAnchoredEdits(
            read.value,
            input.edits.map((edit) => ({
                anchor: { line: edit.line, hash: edit.hash },
                replacement: edit.replacement,
            })),
            { path: displayPath(input.path) },
        );

        if (!result.ok) {
            throw new Error(result.error);
        }

        if (result.content === result.base) {
            throw new Error(
                `No changes made to ${input.path}. The replacements produced identical content.`,
            );
        }

        const diff = generateAnchoredDiff(input.path, result.base, result.content, result.applied);
        const write = await env.writeFile(absolutePath, result.text, context);

        if (!write.ok) {
            throw fileError(input.path, write.error);
        }

        if (context.abortSignal?.aborted) {
            throw new Error("Operation aborted");
        }

        return {
            output: [
                {
                    type: "text" as const,
                    text: `Successfully replaced ${input.edits.length} block(s) in ${input.path}.`,
                },
            ],
            details: {
                diff: diff.diff,
                patch: diff.patch,
                ...(diff.firstChangedLine === undefined
                    ? {}
                    : { firstChangedLine: diff.firstChangedLine }),
            },
        };
    });
}

function wrapAnchoredRead(tool: ToolRegistration): ToolRegistration {
    return {
        ...tool,
        description: `${tool.description}${ANCHORED_READ_NOTE}`,
        execute: async (args, api, context) => {
            const result = await tool.execute(args, api, context);

            if (result.kind !== undefined || result.isError === true) {
                return result;
            }

            const startLine = readStartLine(args);
            const output = result.output?.map((block) =>
                block.type === "text"
                    ? { ...block, text: annotateAnchoredRead(block.text, startLine) }
                    : block,
            );
            const structuredOutput =
                typeof result.structuredOutput === "string"
                    ? annotateAnchoredRead(result.structuredOutput, startLine)
                    : result.structuredOutput;

            return {
                ...result,
                ...(output === undefined ? {} : { output }),
                ...(result.structuredOutput === undefined ? {} : { structuredOutput }),
            };
        },
    };
}

function wrapAnchoredEdit(tool: ToolRegistration): ToolRegistration {
    return {
        ...tool,
        description: ANCHORED_EDIT_DESCRIPTION,
        parameters: anchoredEditSchema,
        prepareArguments: (args: unknown) =>
            prepareAnchoredEditArguments(args, anchoredEditSchema) as never,
        execute: async (args, api, context) => {
            const input = validateAnchoredEditInput(args);

            if (typeof input === "string") {
                throw new Error(input);
            }

            return anchoredEdit(input, api, context);
        },
    };
}

function wrapHybridRead(
    host: HadalHost,
    web: ExtensionWeb,
    tool: ToolRegistration,
): ToolRegistration {
    return {
        ...tool,
        description: `${tool.description}${HYBRID_READ_NOTE}`,
        execute: async (args, api, context) => {
            const result = await tool.execute(args, api, context);

            if (result.kind !== undefined || result.isError === true) {
                return result;
            }

            if ((await effectiveStyle(host, web, api, context)) !== "anchored") {
                return result;
            }

            const startLine = readStartLine(args);
            const output = result.output?.map((block) =>
                block.type === "text"
                    ? { ...block, text: annotateAnchoredRead(block.text, startLine) }
                    : block,
            );
            const structuredOutput =
                typeof result.structuredOutput === "string"
                    ? annotateAnchoredRead(result.structuredOutput, startLine)
                    : result.structuredOutput;

            return {
                ...result,
                ...(output === undefined ? {} : { output }),
                ...(result.structuredOutput === undefined ? {} : { structuredOutput }),
            };
        },
    };
}

function wrapHybridEdit(
    host: HadalHost,
    web: ExtensionWeb,
    tool: ToolRegistration,
): ToolRegistration {
    const schema = { anyOf: [tool.parameters, anchoredEditSchema] } as never;

    return {
        ...tool,
        description: `${tool.description}${HYBRID_EDIT_NOTE}`,
        parameters: schema,
        prepareArguments: (args: unknown) => {
            if (looksAnchoredEditArguments(args)) {
                return prepareAnchoredEditArguments(args, anchoredEditSchema) as never;
            }

            const prepared =
                tool.prepareArguments === undefined ? args : tool.prepareArguments(args);

            return repairToolArguments(prepared, tool.parameters) as never;
        },
        execute: async (args, api, context) => {
            if ((await effectiveStyle(host, web, api, context)) === "anchored") {
                if (looksExactEditArguments(args)) {
                    throw new Error(
                        "Anchored edit style is on for this session; read the file again and edit with { line, hash, replacement } entries.",
                    );
                }

                const input = validateAnchoredEditInput(args);

                if (typeof input === "string") {
                    throw new Error(input);
                }

                return anchoredEdit(input, api, context);
            }

            if (looksAnchoredEditArguments(args)) {
                throw new Error(
                    "Anchored edit style is off for this session; read the file again and edit with { oldText, newText } entries.",
                );
            }

            return tool.execute(args, api, context);
        },
    };
}

export default function createAnchoredEdit(host: HadalHost, web: ExtensionWeb) {
    web.settings([
        {
            name: EDIT_STYLE_SETTING,
            label: "Edit style",
            description: STYLE_DESCRIPTION,
            type: "choice",
            default: "exact",
            choices: [
                { value: "exact", label: "Exact text (default)" },
                { value: "anchored", label: "Anchored line + hash" },
            ],
        },
    ]);

    const style = (): EditStyle => editStyle(web.setting(EDIT_STYLE_SETTING));
    const explicit = (): boolean =>
        typeof web.settingSet === "function" && web.settingSet(EDIT_STYLE_SETTING);
    const profileCanAnchor = (): boolean =>
        typeof host.profileHasAnchoredEdit === "function" && host.profileHasAnchoredEdit();

    // Other modules can read the module setting through this service; a profile's editStyle is per session.
    web.provide({ style: () => style(), styles: EDIT_STYLES });

    const tools = CodingTools.tools ?? [];
    const read = tools.find((tool) => tool.name === "read") as ToolRegistration | undefined;
    const edit = tools.find((tool) => tool.name === "edit") as ToolRegistration | undefined;
    const wraps = [
        ...(read === undefined
            ? []
            : [
                  wrapTool(read, (tool) => {
                      if (explicit()) {
                          return style() === "anchored" ? wrapAnchoredRead(tool) : tool;
                      }

                      if (profileCanAnchor()) {
                          return wrapHybridRead(host, web, tool);
                      }

                      return style() === "anchored" ? wrapAnchoredRead(tool) : tool;
                  }),
              ]),
        ...(edit === undefined
            ? []
            : [
                  wrapTool(edit, (tool) => {
                      if (explicit()) {
                          return style() === "anchored" ? wrapAnchoredEdit(tool) : tool;
                      }

                      if (profileCanAnchor()) {
                          return wrapHybridEdit(host, web, tool);
                      }

                      return style() === "anchored" ? wrapAnchoredEdit(tool) : tool;
                  }),
              ]),
    ];

    return defineExtension({ name: "pocket-anchored-edit", wraps });
}
