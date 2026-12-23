/**
 * The tool definitions the conformance scenarios offer to a model. They are ordinary OpenAI function tools with
 * varied shapes: nested objects, arrays of objects, arrays of numbers, enums, booleans and required fields.
 */
import type { ConformanceTool, JsonObject } from "./types.ts";

function string(description: string): JsonObject {
    return { type: "string", description };
}

function integer(description: string, minimum?: number): JsonObject {
    return {
        type: "integer",
        description,
        ...(minimum === undefined ? {} : { minimum }),
    };
}

function number(description: string, minimum?: number): JsonObject {
    return {
        type: "number",
        description,
        ...(minimum === undefined ? {} : { minimum }),
    };
}

function boolean(description: string): JsonObject {
    return { type: "boolean", description };
}

function arrayOf(items: JsonObject, description?: string, minItems?: number): JsonObject {
    return {
        type: "array",
        ...(description === undefined ? {} : { description }),
        items,
        ...(minItems === undefined ? {} : { minItems }),
    };
}

function objectSchema(
    properties: Record<string, JsonObject>,
    required: string[],
    description?: string,
): JsonObject {
    return {
        type: "object",
        ...(description === undefined ? {} : { description }),
        properties,
        required,
        additionalProperties: false,
    };
}

function stringMap(description: string): JsonObject {
    return { type: "object", description, additionalProperties: { type: "string" } };
}

const assignee = objectSchema(
    {
        name: string("Person's name"),
        email: string("Email address"),
    },
    ["name", "email"],
);

const replacement = objectSchema(
    {
        old_text: string("Exact text to find"),
        new_text: string("Replacement text"),
        replace_all: boolean("Replace every occurrence instead of only the first"),
    },
    ["old_text", "new_text"],
);

const attachment = objectSchema(
    {
        filename: string("File name"),
        mime_type: string("MIME type"),
    },
    ["filename", "mime_type"],
);

const location = objectSchema(
    {
        room: string("Room name"),
        remote: boolean("Whether the meeting is remote"),
    },
    ["room", "remote"],
);

const metricRange = objectSchema(
    {
        from: string("Start of the time range"),
        to: string("End of the time range"),
    },
    ["from", "to"],
);

const metricFilter = objectSchema(
    {
        field: string("Metric label or field to filter"),
        op: {
            type: "string",
            enum: ["eq", "neq", "gt", "gte", "lt", "lte", "contains"],
            description: "Comparison operator",
        },
        value: {
            type: ["string", "number", "boolean"],
            description: "Value to compare against",
        },
    },
    ["field", "op", "value"],
);

const glossaryEntry = objectSchema(
    {
        source: string("Source term"),
        target: string("Target term"),
    },
    ["source", "target"],
);

const chartSeries = objectSchema(
    {
        label: string("Series name"),
        values: arrayOf({ type: "number" }, "Series values"),
    },
    ["label", "values"],
);

const chartOptions = objectSchema(
    {
        stacked: boolean("Stack series"),
        show_legend: boolean("Show the legend"),
    },
    ["stacked", "show_legend"],
);

export const TOOLS = {
    read_file: {
        name: "read_file",
        description: "Read lines from a text file.",
        parameters: objectSchema(
            {
                path: string("File path"),
                start_line: integer("First line to read, 1-based", 1),
                end_line: integer("Last line to read, inclusive", 1),
            },
            ["path"],
        ),
    },
    write_file: {
        name: "write_file",
        description: "Write a file with the given content.",
        parameters: objectSchema(
            {
                path: string("File path"),
                content: string("Complete file content"),
                create_dirs: boolean("Create parent directories when missing"),
            },
            ["path", "content"],
        ),
    },
    edit_file: {
        name: "edit_file",
        description: "Replace exact text in a file with one or more replacements.",
        parameters: objectSchema(
            {
                path: string("File path"),
                replacements: arrayOf(replacement, "Ordered replacements", 1),
            },
            ["path", "replacements"],
        ),
    },
    list_files: {
        name: "list_files",
        description: "List files and directories under a path.",
        parameters: objectSchema(
            {
                path: string("Directory path"),
                max_depth: integer("Maximum directory depth", 1),
                include_hidden: boolean("Include hidden entries"),
            },
            ["path"],
        ),
    },
    search_files: {
        name: "search_files",
        description: "Search file contents for text or a pattern.",
        parameters: objectSchema(
            {
                query: string("Text or pattern to search for"),
                path: string("Directory to search under"),
                file_glob: string("Glob limiting which files are searched"),
                case_sensitive: boolean("Match case"),
                limit: integer("Maximum number of matches", 1),
            },
            ["query"],
        ),
    },
    move_file: {
        name: "move_file",
        description: "Move a file to another path.",
        parameters: objectSchema(
            {
                source: string("Current path"),
                destination: string("New path"),
                overwrite: boolean("Replace an existing destination file"),
            },
            ["source", "destination"],
        ),
    },
    delete_file: {
        name: "delete_file",
        description: "Delete a file after an explicit confirmation.",
        parameters: objectSchema(
            {
                path: string("File path"),
                confirm: {
                    type: "boolean",
                    const: true,
                    description: "Confirmation that the file should be deleted",
                },
            },
            ["path", "confirm"],
        ),
    },
    run_shell: {
        name: "run_shell",
        description: "Run a shell command and return its output.",
        parameters: objectSchema(
            {
                command: string("Command line to run"),
                cwd: string("Working directory"),
                timeout_ms: integer("Timeout in milliseconds", 1),
                env: stringMap("Extra environment variables"),
            },
            ["command"],
        ),
    },
    http_request: {
        name: "http_request",
        description: "Send an HTTP request and return the response.",
        parameters: objectSchema(
            {
                method: {
                    type: "string",
                    enum: ["GET", "POST", "PUT", "PATCH", "DELETE"],
                    description: "HTTP method",
                },
                url: string("Request URL"),
                headers: stringMap("Request headers"),
                body: string("Raw request body"),
                timeout_ms: integer("Timeout in milliseconds", 1),
            },
            ["method", "url"],
        ),
    },
    create_ticket: {
        name: "create_ticket",
        description: "Create an issue ticket with labels and an assignee.",
        parameters: objectSchema(
            {
                title: string("Ticket title"),
                priority: {
                    type: "string",
                    enum: ["low", "medium", "high", "critical"],
                    description: "Ticket priority",
                },
                labels: arrayOf({ type: "string" }, "Labels", 1),
                assignee,
                estimate_hours: number("Estimated hours", 0),
                description: string("Ticket body"),
            },
            ["title", "priority", "labels", "assignee"],
        ),
    },
    schedule_meeting: {
        name: "schedule_meeting",
        description: "Schedule a meeting with attendees and a location.",
        parameters: objectSchema(
            {
                title: string("Meeting title"),
                start: string("Start time in ISO 8601"),
                duration_minutes: integer("Duration in minutes", 1),
                attendees: arrayOf(assignee, "Meeting attendees", 1),
                location,
            },
            ["title", "start", "duration_minutes", "attendees", "location"],
        ),
    },
    send_message: {
        name: "send_message",
        description: "Send a message to one or more people, optionally with attachments.",
        parameters: objectSchema(
            {
                recipients: arrayOf({ type: "string" }, "Email addresses", 1),
                text: string("Message text"),
                attachments: arrayOf(attachment, "File attachments"),
                priority: {
                    type: "string",
                    enum: ["low", "normal", "high"],
                    description: "Message priority",
                },
            },
            ["recipients", "text"],
        ),
    },
    query_metrics: {
        name: "query_metrics",
        description: "Query a metric over a time range with optional grouping and filters.",
        parameters: objectSchema(
            {
                metric: string("Metric name"),
                range: metricRange,
                group_by: arrayOf({ type: "string" }, "Fields to group by"),
                filters: arrayOf(metricFilter, "Filters to apply"),
                limit: integer("Maximum number of rows", 1),
            },
            ["metric", "range"],
        ),
    },
    translate_text: {
        name: "translate_text",
        description: "Translate text between languages with an optional glossary.",
        parameters: objectSchema(
            {
                text: string("Text to translate"),
                source_language: string("Source language code"),
                target_language: string("Target language code"),
                preserve_formatting: boolean("Keep line breaks and formatting"),
                glossary: arrayOf(glossaryEntry, "Term translations"),
            },
            ["text", "source_language", "target_language"],
        ),
    },
    create_chart: {
        name: "create_chart",
        description: "Create a chart from one or more numeric series.",
        parameters: objectSchema(
            {
                title: string("Chart title"),
                type: {
                    type: "string",
                    enum: ["line", "bar", "scatter", "pie"],
                    description: "Chart type",
                },
                series: arrayOf(chartSeries, "Data series", 1),
                options: chartOptions,
            },
            ["title", "type", "series", "options"],
        ),
    },
} satisfies Record<string, ConformanceTool>;

export type ToolName = keyof typeof TOOLS;

/** Build the tool list for a scenario from names in `TOOLS`, keeping the order given. */
export function toolsFor(...names: ToolName[]): ConformanceTool[] {
    return names.map((name) => TOOLS[name]);
}
