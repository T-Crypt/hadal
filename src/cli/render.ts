/**
 * How the CLI draws: one palette taken from HADAL's own tokens, a status line on the terminal's last row while a run
 * works, and plain text when colour or a terminal is missing. No per-person themes: a terminal has 256 colours and no
 * cascade, so the CLI uses the one palette and stops there.
 */
const PALETTE = {
    ink: "229;241;252",
    muted: "129;152;173",
    signal: "101;217;255",
    second: "155;138;255",
    ok: "114;230;193",
    warn: "240;198;116",
    err: "255;138;155",
} as const;

export type Colour = keyof typeof PALETTE;

/** True when this process may colour its output: a terminal, no `NO_COLOR`, and not `TERM=dumb`. */
export const colour = Boolean(
    process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb",
);

/** True when the CLI may rewrite a status line: a terminal, and no `TERM=dumb`. */
const status = Boolean(process.stdout.isTTY && process.env.TERM !== "dumb");

export function paint(text: string, colourName: Colour): string {
    return colour && text !== "" ? `\u001b[38;2;${PALETTE[colourName]}m${text}\u001b[0m` : text;
}

export function dim(text: string): string {
    return colour && text !== "" ? `\u001b[38;2;${PALETTE.muted}m${text}\u001b[0m` : text;
}

let statusShown = "";

/** Columns a status line can use: 80 at most, or one less than a narrower terminal. */
export function statusWidth(columns: number | undefined = process.stdout.columns): number {
    return Math.min(80, Math.max(20, (columns ?? 81) - 1));
}

/** Put `text` on the terminal's last row, replacing the last status. Nothing is drawn without a terminal. */
export function showStatus(text: string): void {
    if (!status) {
        return;
    }

    // Past the terminal's width a status line wraps and leaves the tail of its last drawing behind.
    const fitted = shorten(text, statusWidth());

    if (fitted === statusShown) {
        return;
    }

    statusShown = fitted;
    process.stdout.write(`\r\u001b[2K${dim(fitted)}`);
}

/** Remove the status line, so the next printed line starts clean. */
export function clearStatus(): void {
    if (statusShown === "") {
        return;
    }

    statusShown = "";
    process.stdout.write("\r\u001b[2K");
}

/** Print a whole line, after clearing the status line. */
export function say(text: string): void {
    clearStatus();
    process.stdout.write(`${text}\n`);
}

/** Print text that has no newline of its own, such as a streamed answer's next characters. */
export function write(text: string): void {
    if (text === "") {
        return;
    }

    clearStatus();
    process.stdout.write(text);
}

/** Finish a streamed line. */
export function endLine(): void {
    clearStatus();
    process.stdout.write("\n");
}

/** The first line of some text, cut to `max` characters with an ellipsis. */
export function oneLine(text: string, max = 120): string {
    const line = text.split("\n", 1)[0]!.trim();

    return shorten(line, max);
}

/** Text cut to `max` characters, with a trailing ellipsis when it is longer. */
export function shorten(text: string, max: number): string {
    if (max <= 0) {
        return "";
    }

    const chars = [...text];

    if (chars.length <= max) {
        return text;
    }

    if (max === 1) {
        return "…";
    }

    return `${chars.slice(0, max - 1).join("")}…`;
}

/** A figure in compact form for a status line: 1234 tokens is "1.2k". */
export function figures(value: number): string {
    return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** A dollar figure for the status line: cents when it has them, more digits for tiny costs. */
export function money(cost: number): string {
    if (!Number.isFinite(cost) || cost < 0) {
        return "";
    }

    if (cost === 0) {
        return "$0";
    }

    if (cost >= 100) {
        return `$${Math.round(cost)}`;
    }

    if (cost >= 0.9995) {
        return `$${cost.toFixed(2)}`;
    }

    if (cost >= 0.00995) {
        return `$${cost.toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`;
    }

    return `$${cost.toFixed(4)}`;
}

/** What the context holds: a share of the model's window, or its tokens when the window is not known. */
export function contextLabel(tokens: number, window?: number, estimated = false): string {
    if (!Number.isFinite(tokens) || tokens < 0) {
        return "";
    }

    const mark = estimated ? "~" : "";

    if (window !== undefined && Number.isFinite(window) && window > 0) {
        const percent = Math.min(100, Math.max(0, Math.round((tokens / window) * 100)));

        return `ctx ${mark}${percent}%`;
    }

    return `ctx ${mark}${figures(tokens)}`;
}

/** What a working run's status line has to say, from the newest view. */
export type StatusFields = {
    /** Seconds the run has been working. */
    seconds: number;
    /** Tool calls so far, when the view lists any. */
    calls?: number;
    /** The model's name. */
    model?: string;
    /** Tokens the context holds, from the view's stats. */
    contextTokens?: number;
    /** The model's context window, when the view knows it. */
    contextWindow?: number;
    /** True when the server estimated the context size rather than measuring it. */
    contextEstimated?: boolean;
    /** Dollars spent so far in the session. */
    cost?: number;
    /** The lock policy's short name, true when locked with no name, or undefined when not locked. */
    locked?: string | true;
};

type StatusPart = { key: string; text: string; priority: number };

function lockText(locked: string | true): string {
    if (locked === true) {
        return "locked";
    }

    const scope = locked.trim();

    if (scope === "") {
        return "locked";
    }

    return `locked ${scope === "anthropic" ? "claude" : scope}`;
}

/**
 * The working status line: seconds, calls, model, context, cost, and lock state when known. It fits `width` columns
 * (80 by default). When it is too long the model shortens first, then optional fields drop in order of least
 * importance: cost, context, calls, model, lock. The lock stays longest because it is a safety fact.
 */
export function statusLine(fields: StatusFields, width = 80): string {
    const head = `working ${fields.seconds}s`;
    const parts: StatusPart[] = [];

    if (fields.calls !== undefined && fields.calls > 0) {
        parts.push({
            key: "calls",
            text: `${figures(fields.calls)} call${fields.calls === 1 ? "" : "s"}`,
            priority: 60,
        });
    }

    if (fields.model !== undefined && fields.model !== "") {
        parts.push({ key: "model", text: fields.model, priority: 70 });
    }

    if (fields.contextTokens !== undefined) {
        const context = contextLabel(
            fields.contextTokens,
            fields.contextWindow,
            fields.contextEstimated,
        );

        if (context !== "") {
            parts.push({ key: "context", text: context, priority: 50 });
        }
    }

    if (fields.cost !== undefined) {
        const cost = money(fields.cost);

        if (cost !== "") {
            parts.push({ key: "cost", text: cost, priority: 40 });
        }
    }

    if (fields.locked !== undefined) {
        parts.push({ key: "lock", text: lockText(fields.locked), priority: 80 });
    }

    const line = (items: StatusPart[]) =>
        `  ${[head, ...items.map((part) => part.text)].join(" · ")}`;
    const limit = Math.max(1, width);

    for (;;) {
        const text = line(parts);

        if (text.length <= limit || parts.length === 0) {
            return shorten(text, limit);
        }

        const model = parts.find((part) => part.key === "model");

        if (model !== undefined) {
            const without = line(parts.filter((part) => part !== model));
            const room = limit - without.length - " · ".length;

            if (room >= 8 && model.text.length > room) {
                model.text = shorten(model.text, room);

                continue;
            }
        }

        const lowest = [...parts].sort((a, b) => a.priority - b.priority)[0]!;

        parts.splice(parts.indexOf(lowest), 1);
    }
}
