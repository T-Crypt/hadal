/**
 * A small, strict YAML subset for HADAL's harness config. It reads block mappings and sequences, quoted and plain
 * scalars, flow lists and maps on one line, and literal or folded block scalars (`|`, `>` with `-`/`+`). It refuses
 * tabs in indentation, anchors and aliases, tags, directives, multiple documents, duplicate keys, and trailing
 * content, with the line number in the error. It is not a general YAML parser; the schema layer owns the meaning.
 */

export class YamlError extends Error {
    readonly line: number;

    constructor(line: number, message: string) {
        super(`line ${line}: ${message}`);
        this.name = "YamlError";
        this.line = line;
    }
}

type RawLine = { raw: string; number: number };

type ContentLine = {
    raw: string;
    number: number;
    indent: number;
    text: string;
    blank: boolean;
};

type MapEntry = { key: string; rest: string; number: number };

const BLOCK_HEADER = /^([|>])([+-])?$/;

function leadingSpaces(raw: string): number {
    let count = 0;

    while (count < raw.length && raw[count] === " ") {
        count++;
    }

    return count;
}

/** Text without a trailing comment: `#` starts a comment at line start or after whitespace, outside quotes. */
function stripComment(text: string): string {
    let single = false;
    let double = false;

    for (let index = 0; index < text.length; index++) {
        const char = text[index]!;

        if (double) {
            if (char === "\\") {
                index++;
                continue;
            }

            if (char === '"') {
                double = false;
            }

            continue;
        }

        if (single) {
            if (char === "'") {
                if (text[index + 1] === "'") {
                    index++;
                    continue;
                }

                single = false;
            }

            continue;
        }

        if (char === '"' || char === "'") {
            const previous = index === 0 ? " " : text[index - 1]!;
            const startsToken = /[\s:\-[{,]/.test(previous);

            if (startsToken) {
                if (char === '"') {
                    double = true;
                } else {
                    single = true;
                }
            }

            continue;
        }

        if (char === "#" && (index === 0 || /\s/.test(text[index - 1]!))) {
            return text.slice(0, index).trimEnd();
        }
    }

    return text.trimEnd();
}

function prepare(text: string): { lines: ContentLine[]; raw: RawLine[] } {
    const raw = text.split(/\r?\n/).map((line, index) => ({ raw: line, number: index + 1 }));
    const lines = raw.map(({ raw: line, number }): ContentLine => {
        const indent = leadingSpaces(line);

        if (line[indent] === "\t") {
            throw new YamlError(number, "tabs are not allowed in indentation; use spaces");
        }

        const body = line.slice(indent);
        const trimmed = body.trim();

        if (trimmed === "" || trimmed.startsWith("#")) {
            return { raw: line, number, indent, text: "", blank: true };
        }

        const text = stripComment(body);

        if (text === "") {
            return { raw: line, number, indent, text: "", blank: true };
        }

        if (text === "---" || text === "...") {
            throw new YamlError(number, "document markers are not supported; give one mapping");
        }

        if (text.startsWith("%")) {
            throw new YamlError(number, "directives are not supported");
        }

        if (text.startsWith("? ")) {
            throw new YamlError(number, "explicit keys are not supported");
        }

        return { raw: line, number, indent, text, blank: false };
    });

    return { lines, raw };
}

function looksLikeSequence(text: string): boolean {
    return text === "-" || text.startsWith("- ");
}

function plainScalar(text: string, line: number): unknown {
    const value = text.trim();

    if (value === "") {
        return null;
    }

    if (/^[&*!%@`]/.test(value)) {
        throw new YamlError(
            line,
            "anchors, aliases, tags and other YAML markers are not supported",
        );
    }

    if (value === "~" || value === "null" || value === "Null" || value === "NULL") {
        return null;
    }

    if (value === "true" || value === "True" || value === "TRUE") {
        return true;
    }

    if (value === "false" || value === "False" || value === "FALSE") {
        return false;
    }

    if (/^[-+]?(0|[1-9][0-9]*)$/.test(value)) {
        const number = Number(value);

        if (Number.isSafeInteger(number)) {
            return number;
        }
    }

    if (/^[-+]?(0|[1-9][0-9]*)\.[0-9]+$/.test(value)) {
        const number = Number(value);

        if (Number.isFinite(number)) {
            return number;
        }
    }

    if (value.includes(": ")) {
        throw new YamlError(line, "a plain value cannot contain ': '; put the value in quotes");
    }

    return value;
}

function parseDoubleQuoted(text: string, line: number): { value: string; length: number } {
    let index = 1;

    while (index < text.length) {
        const char = text[index]!;

        if (char === "\\") {
            index += 2;
            continue;
        }

        if (char === '"') {
            const slice = text.slice(0, index + 1);
            let value: unknown;

            try {
                value = JSON.parse(slice);
            } catch {
                throw new YamlError(line, "invalid double-quoted string");
            }

            if (typeof value !== "string") {
                throw new YamlError(line, "invalid double-quoted string");
            }

            return { value, length: index + 1 };
        }

        index++;
    }

    throw new YamlError(line, "unterminated double-quoted string");
}

function parseSingleQuoted(text: string, line: number): { value: string; length: number } {
    let index = 1;
    let value = "";

    while (index < text.length) {
        const char = text[index]!;

        if (char === "'") {
            if (text[index + 1] === "'") {
                value += "'";
                index += 2;
                continue;
            }

            return { value, length: index + 1 };
        }

        value += char;
        index++;
    }

    throw new YamlError(line, "unterminated single-quoted string");
}

/** A flow collection or quoted scalar on one line. */
function parseInline(text: string, line: number): unknown {
    const trimmed = text.trim();

    if (trimmed === "") {
        return null;
    }

    if (trimmed.startsWith('"')) {
        const quoted = parseDoubleQuoted(trimmed, line);

        if (quoted.length !== trimmed.length) {
            throw new YamlError(line, "unexpected text after a quoted string");
        }

        return quoted.value;
    }

    if (trimmed.startsWith("'")) {
        const quoted = parseSingleQuoted(trimmed, line);

        if (quoted.length !== trimmed.length) {
            throw new YamlError(line, "unexpected text after a quoted string");
        }

        return quoted.value;
    }

    if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
        const parser = new FlowParser(trimmed, line);

        return parser.parseValue();
    }

    return plainScalar(trimmed, line);
}

class FlowParser {
    readonly #text: string;
    readonly #line: number;
    #at = 0;

    constructor(text: string, line: number) {
        this.#text = text;
        this.#line = line;
    }

    #skip(): void {
        while (this.#at < this.#text.length && /\s/.test(this.#text[this.#at]!)) {
            this.#at++;
        }
    }

    #fail(message: string): never {
        throw new YamlError(this.#line, message);
    }

    parseValue(): unknown {
        this.#skip();

        const char = this.#text[this.#at];

        if (char === "[") {
            return this.#parseSequence();
        }

        if (char === "{") {
            return this.#parseMap();
        }

        if (char === '"') {
            return this.#parseQuoted('"');
        }

        if (char === "'") {
            return this.#parseQuoted("'");
        }

        const start = this.#at;

        while (this.#at < this.#text.length && !/[,}\]]/.test(this.#text[this.#at]!)) {
            this.#at++;
        }

        const token = this.#text.slice(start, this.#at).trim();

        if (token === "") {
            this.#fail("expected a value");
        }

        return plainScalar(token, this.#line);
    }

    #parseQuoted(quote: '"' | "'"): string {
        const start = this.#at;

        if (quote === '"') {
            const slice = this.#text.slice(start);
            const result = parseDoubleQuoted(slice, this.#line);

            this.#at += result.length;

            return result.value;
        }

        const slice = this.#text.slice(start);
        const result = parseSingleQuoted(slice, this.#line);

        this.#at += result.length;

        return result.value;
    }

    #parseSequence(): unknown[] {
        this.#at++;
        this.#skip();

        const items: unknown[] = [];

        if (this.#text[this.#at] === "]") {
            this.#at++;

            return items;
        }

        while (true) {
            items.push(this.parseValue());
            this.#skip();

            const char = this.#text[this.#at];

            if (char === ",") {
                this.#at++;
                this.#skip();

                if (this.#text[this.#at] === "]") {
                    this.#fail("a flow sequence cannot end with a comma");
                }

                continue;
            }

            if (char === "]") {
                this.#at++;

                return items;
            }

            this.#fail("expected ',' or ']' in a flow sequence");
        }
    }

    #parseMap(): Record<string, unknown> {
        this.#at++;
        this.#skip();

        const map: Record<string, unknown> = {};

        if (this.#text[this.#at] === "}") {
            this.#at++;

            return map;
        }

        while (true) {
            this.#skip();
            let key: string;

            if (this.#text[this.#at] === '"' || this.#text[this.#at] === "'") {
                key = this.#parseQuoted(this.#text[this.#at] as '"' | "'");
            } else {
                const start = this.#at;

                while (this.#at < this.#text.length && !/:|\}/.test(this.#text[this.#at]!)) {
                    this.#at++;
                }

                key = this.#text.slice(start, this.#at).trim();
            }

            if (key === "") {
                this.#fail("a flow map needs a key");
            }

            this.#skip();

            if (this.#text[this.#at] !== ":") {
                this.#fail("expected ':' after a flow map key");
            }

            this.#at++;
            const value = this.parseValue();

            if (Object.hasOwn(map, key)) {
                this.#fail(`duplicate key ${JSON.stringify(key)}`);
            }

            map[key] = value;
            this.#skip();

            const char = this.#text[this.#at];

            if (char === ",") {
                this.#at++;
                this.#skip();

                if (this.#text[this.#at] === "}") {
                    this.#fail("a flow map cannot end with a comma");
                }

                continue;
            }

            if (char === "}") {
                this.#at++;

                return map;
            }

            this.#fail("expected ',' or '}' in a flow map");
        }
    }

    atEnd(): boolean {
        this.#skip();

        return this.#at === this.#text.length;
    }
}

function splitKey(text: string, line: number): MapEntry | undefined {
    if (text.startsWith('"') || text.startsWith("'")) {
        const quoted = text.startsWith('"')
            ? parseDoubleQuoted(text, line)
            : parseSingleQuoted(text, line);
        let at = quoted.length;

        while (text[at] === " ") {
            at++;
        }

        if (text[at] !== ":") {
            return undefined;
        }

        const after = text.slice(at + 1);

        if (after !== "" && !after.startsWith(" ")) {
            return undefined;
        }

        return { key: quoted.value, rest: after.trim(), number: line };
    }

    let index = 0;

    while (index < text.length) {
        if (text[index] === ":") {
            const next = text[index + 1];

            if (next === undefined || next === " " || next === "\t") {
                const key = text.slice(0, index).trim();

                if (key === "") {
                    throw new YamlError(line, "a mapping key cannot be empty");
                }

                return { key, rest: text.slice(index + 1).trim(), number: line };
            }
        }

        index++;
    }

    return undefined;
}

class Parser {
    readonly #lines: ContentLine[];
    readonly #raw: RawLine[];
    #at = 0;

    constructor(lines: ContentLine[], raw: RawLine[]) {
        this.#lines = lines;
        this.#raw = raw;
    }

    #nextContent(from = this.#at): number {
        let index = from;

        while (index < this.#lines.length && this.#lines[index]!.blank) {
            index++;
        }

        return index < this.#lines.length ? index : -1;
    }

    parseDocument(): unknown {
        let index = this.#nextContent();

        if (index < 0) {
            return null;
        }

        const line = this.#lines[index]!;

        if (line.indent !== 0) {
            throw new YamlError(line.number, "the document must start at column 1");
        }

        let value: unknown;

        if (line.text.startsWith("[") || line.text.startsWith("{")) {
            const flow = new FlowParser(line.text, line.number);

            value = flow.parseValue();

            if (!flow.atEnd()) {
                throw new YamlError(line.number, "unexpected text after a flow collection");
            }

            this.#at = index + 1;
        } else if (looksLikeSequence(line.text)) {
            value = this.#parseSequence(0);
        } else {
            value = this.#parseMapping(0);
        }

        index = this.#nextContent();

        if (index >= 0) {
            throw new YamlError(
                this.#lines[index]!.number,
                "unexpected content after the document",
            );
        }

        return value;
    }

    #parseBlock(indent: number): unknown {
        const index = this.#nextContent();

        if (index < 0) {
            return null;
        }

        const line = this.#lines[index]!;

        if (line.indent !== indent) {
            throw new YamlError(line.number, "unexpected indentation");
        }

        return looksLikeSequence(line.text)
            ? this.#parseSequence(indent)
            : this.#parseMapping(indent);
    }

    #parseSequence(indent: number): unknown[] {
        const items: unknown[] = [];

        while (true) {
            const index = this.#nextContent();

            if (index < 0) {
                break;
            }

            const line = this.#lines[index]!;

            if (line.indent < indent) {
                break;
            }

            if (line.indent > indent) {
                throw new YamlError(line.number, "unexpected indentation");
            }

            if (!looksLikeSequence(line.text)) {
                break;
            }

            this.#at = index + 1;
            const afterDash = line.text.slice(1);
            let offset = 0;

            while (offset < afterDash.length && afterDash[offset] === " ") {
                offset++;
            }

            const rest = afterDash.slice(offset);

            if (rest === "") {
                const next = this.#nextContent();

                if (next >= 0 && this.#lines[next]!.indent > indent) {
                    items.push(this.#parseBlock(this.#lines[next]!.indent));
                } else {
                    items.push(null);
                }

                continue;
            }

            const itemIndent = indent + 1 + offset;
            const header = BLOCK_HEADER.exec(rest);

            if (header !== null) {
                items.push(this.#parseBlockScalar(indent, header[1]!, header[2], line.number));
                continue;
            }

            const entry = splitKey(rest, line.number);

            if (entry !== undefined) {
                // The first mapping entry shares the dash line; its keys align at itemIndent.
                items.push(this.#parseMapping(itemIndent, entry));
                continue;
            }

            if (rest.startsWith("[") || rest.startsWith("{")) {
                const flow = new FlowParser(rest, line.number);

                const value = flow.parseValue();

                if (!flow.atEnd()) {
                    throw new YamlError(line.number, "unexpected text after a flow collection");
                }

                items.push(value);
            } else if (rest.startsWith('"') || rest.startsWith("'")) {
                items.push(parseInline(rest, line.number));
            } else {
                items.push(plainScalar(rest, line.number));
            }

            const next = this.#nextContent();

            if (next >= 0 && this.#lines[next]!.indent > indent) {
                throw new YamlError(this.#lines[next]!.number, "unexpected indentation");
            }
        }

        return items;
    }

    #parseMapping(indent: number, first?: MapEntry): Record<string, unknown> {
        const map: Record<string, unknown> = {};
        let entry = first;

        while (true) {
            if (entry === undefined) {
                const index = this.#nextContent();

                if (index < 0) {
                    break;
                }

                const line = this.#lines[index]!;

                if (line.indent < indent) {
                    break;
                }

                if (line.indent > indent) {
                    throw new YamlError(line.number, "unexpected indentation");
                }

                if (looksLikeSequence(line.text)) {
                    break;
                }

                entry = splitKey(line.text, line.number);

                if (entry === undefined) {
                    throw new YamlError(line.number, "expected 'key: value'");
                }

                this.#at = index + 1;
            }

            if (Object.hasOwn(map, entry.key)) {
                throw new YamlError(entry.number, `duplicate key ${JSON.stringify(entry.key)}`);
            }

            map[entry.key] = this.#parseValue(entry, indent);
            entry = undefined;
        }

        return map;
    }

    #parseValue(entry: MapEntry, keyIndent: number): unknown {
        const rest = entry.rest;

        if (rest !== "") {
            const header = BLOCK_HEADER.exec(rest);

            if (header !== null) {
                return this.#parseBlockScalar(keyIndent, header[1]!, header[2], entry.number);
            }

            return parseInline(rest, entry.number);
        }

        const index = this.#nextContent();

        if (index < 0) {
            return null;
        }

        const line = this.#lines[index]!;

        if (line.indent > keyIndent) {
            return this.#parseBlock(line.indent);
        }

        if (line.indent === keyIndent && looksLikeSequence(line.text)) {
            return this.#parseSequence(keyIndent);
        }

        return null;
    }

    #parseBlockScalar(
        parentIndent: number,
        style: string,
        chomp: string | undefined,
        lineNumber: number,
    ): string {
        let probe = this.#at;
        let blockIndent: number | undefined;

        while (probe < this.#raw.length) {
            const raw = this.#raw[probe]!.raw;

            if (raw.trim() === "") {
                probe++;
                continue;
            }

            const indent = leadingSpaces(raw);

            if (indent <= parentIndent) {
                break;
            }

            blockIndent = indent;
            break;
        }

        if (blockIndent === undefined) {
            // An empty block scalar when the next content line is not indented under the header.
            // Blank lines right after the header belong to it only with keep chomping.
            if (chomp === "+") {
                let count = 0;

                while (this.#at < this.#raw.length && this.#raw[this.#at]!.raw.trim() === "") {
                    count++;
                    this.#at++;
                }

                return "\n".repeat(count);
            }

            return "";
        }

        const content: string[] = [];

        while (this.#at < this.#raw.length) {
            const raw = this.#raw[this.#at]!.raw;

            if (raw.trim() === "") {
                content.push("");
                this.#at++;
                continue;
            }

            const indent = leadingSpaces(raw);

            if (indent < blockIndent) {
                break;
            }

            content.push(raw.slice(blockIndent));
            this.#at++;
        }

        let trailing = 0;

        while (trailing < content.length && content[content.length - 1 - trailing] === "") {
            trailing++;
        }

        const core = content.slice(0, content.length - trailing);
        let value: string;

        if (style === "|") {
            value = core.join("\n");
        } else {
            let folded = "";

            for (const line of core) {
                if (line === "") {
                    folded += "\n";
                } else if (folded === "" || folded.endsWith("\n")) {
                    folded += line;
                } else {
                    folded += ` ${line}`;
                }
            }

            value = folded;
        }

        if (chomp === "-") {
            return value;
        }

        if (chomp === "+") {
            return `${value}\n${"\n".repeat(trailing)}`;
        }

        return core.length > 0 ? `${value}\n` : "";
    }
}

/** Parses the strict YAML subset. Throws `YamlError` with the line number on a syntax problem. */
export function parseYaml(text: string): unknown {
    const { lines, raw } = prepare(text);

    return new Parser(lines, raw).parseDocument();
}
