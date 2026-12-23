/**
 * The conformance suite's JSON Schema subset and argument matchers. It validates decoded tool arguments against the
 * schemas the runner sends to the endpoint, and checks scenario expectations without depending on JSON formatting or
 * object key order.
 */
import type { ArgMatcher, JsonObject, JsonValue } from "./types.ts";

export function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Structural JSON equality: object key order does not matter, array order does. */
export function deepEqual(a: unknown, b: unknown): boolean {
    if (a === b) {
        return true;
    }

    if (Array.isArray(a) && Array.isArray(b)) {
        return a.length === b.length && a.every((item, index) => deepEqual(item, b[index]));
    }

    if (isPlainObject(a) && isPlainObject(b)) {
        const keys = Object.keys(a);

        return (
            keys.length === Object.keys(b).length &&
            keys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
        );
    }

    return false;
}

/** A JSON value's kind, for schema error messages. */
function kindOf(value: unknown): string {
    if (value === null) {
        return "null";
    }

    if (Array.isArray(value)) {
        return "array";
    }

    if (typeof value === "number") {
        return Number.isInteger(value) ? "integer" : "number";
    }

    return typeof value;
}

function matchesType(type: string, value: unknown): boolean {
    switch (type) {
        case "object":
            return isPlainObject(value);
        case "array":
            return Array.isArray(value);
        case "string":
            return typeof value === "string";
        case "number":
            return typeof value === "number" && Number.isFinite(value);
        case "integer":
            return typeof value === "number" && Number.isInteger(value);
        case "boolean":
            return typeof value === "boolean";
        case "null":
            return value === null;
        default:
            return false;
    }
}

/**
 * Validate `value` against the JSON Schema subset the suite's tool definitions use: type, properties, required,
 * additionalProperties, items, enum, const, string length and pattern, numeric bounds and array bounds. It returns
 * readable errors pointing at the offending field; an empty list means the value conforms.
 */
export function validateSchema(
    schema: unknown,
    value: unknown,
    path = "$",
    errors: string[] = [],
): string[] {
    if (errors.length >= 20) {
        return errors;
    }

    if (schema === true) {
        return errors;
    }

    if (schema === false) {
        errors.push(`${path}: no value is allowed`);

        return errors;
    }

    if (!isPlainObject(schema)) {
        return errors;
    }

    const typed = schema as JsonObject;

    if (typeof typed.type === "string" || Array.isArray(typed.type)) {
        const types = (typeof typed.type === "string" ? [typed.type] : typed.type).filter(
            (entry): entry is string => typeof entry === "string",
        );

        if (types.length > 0 && !types.some((type) => matchesType(type, value))) {
            errors.push(`${path}: expected ${types.join(" or ")}, got ${kindOf(value)}`);

            return errors;
        }
    }

    if (Array.isArray(typed.enum) && !typed.enum.some((entry) => deepEqual(entry, value))) {
        errors.push(`${path}: must be one of ${brief(typed.enum)}`);
    }

    if (Object.hasOwn(typed, "const") && !deepEqual(typed.const, value)) {
        errors.push(`${path}: must equal ${brief(typed.const)}`);
    }

    if (typeof value === "string") {
        const length = [...value].length;

        if (typeof typed.minLength === "number" && length < typed.minLength) {
            errors.push(`${path}: must have at least ${String(typed.minLength)} characters`);
        }

        if (typeof typed.maxLength === "number" && length > typed.maxLength) {
            errors.push(`${path}: must have at most ${String(typed.maxLength)} characters`);
        }

        if (typeof typed.pattern === "string" && !new RegExp(typed.pattern).test(value)) {
            errors.push(`${path}: must match /${typed.pattern}/`);
        }
    }

    if (typeof value === "number") {
        if (typeof typed.minimum === "number" && value < typed.minimum) {
            errors.push(`${path}: must be at least ${String(typed.minimum)}`);
        }

        if (typeof typed.maximum === "number" && value > typed.maximum) {
            errors.push(`${path}: must be at most ${String(typed.maximum)}`);
        }

        if (typeof typed.exclusiveMinimum === "number" && value <= typed.exclusiveMinimum) {
            errors.push(`${path}: must be greater than ${String(typed.exclusiveMinimum)}`);
        }

        if (typeof typed.exclusiveMaximum === "number" && value >= typed.exclusiveMaximum) {
            errors.push(`${path}: must be less than ${String(typed.exclusiveMaximum)}`);
        }
    }

    if (Array.isArray(value)) {
        if (typeof typed.minItems === "number" && value.length < typed.minItems) {
            errors.push(`${path}: must have at least ${String(typed.minItems)} items`);
        }

        if (typeof typed.maxItems === "number" && value.length > typed.maxItems) {
            errors.push(`${path}: must have at most ${String(typed.maxItems)} items`);
        }

        if (typed.items !== undefined) {
            for (const [index, item] of value.entries()) {
                validateSchema(typed.items, item, `${path}[${String(index)}]`, errors);
            }
        }
    }

    if (isPlainObject(value)) {
        const keys = Object.keys(value);

        if (typeof typed.minProperties === "number" && keys.length < typed.minProperties) {
            errors.push(`${path}: must have at least ${String(typed.minProperties)} properties`);
        }

        if (typeof typed.maxProperties === "number" && keys.length > typed.maxProperties) {
            errors.push(`${path}: must have at most ${String(typed.maxProperties)} properties`);
        }

        if (Array.isArray(typed.required)) {
            for (const key of typed.required) {
                if (typeof key === "string" && !Object.hasOwn(value, key)) {
                    errors.push(`${path}.${key}: required field is missing`);
                }
            }
        }

        const properties = isPlainObject(typed.properties) ? typed.properties : {};

        for (const key of keys) {
            if (Object.hasOwn(properties, key)) {
                validateSchema(properties[key], value[key], `${path}.${key}`, errors);
            } else if (typed.additionalProperties === false) {
                errors.push(`${path}.${key}: additional property is not allowed`);
            } else if (typed.additionalProperties !== undefined) {
                validateSchema(typed.additionalProperties, value[key], `${path}.${key}`, errors);
            }
        }
    }

    return errors;
}

/** Trim and collapse runs of whitespace in a string, for prose comparisons where spacing is not the thing tested. */
export function normalizeWhitespace(text: string): string {
    return text.replace(/\s+/g, " ").trim();
}

export function exact(value: JsonValue): ArgMatcher {
    return { match: "exact", value };
}

export function collapsed(value: string): ArgMatcher {
    return { match: "collapsed", value };
}

export function contains(value: string): ArgMatcher {
    return { match: "contains", value };
}

export function pattern(pattern: string, flags?: string): ArgMatcher {
    return flags === undefined ? { match: "regex", pattern } : { match: "regex", pattern, flags };
}

/** Whether a decoded argument value satisfies a scenario matcher. */
export function matchArg(matcher: ArgMatcher, actual: unknown): boolean {
    switch (matcher.match) {
        case "exact":
            return deepEqual(matcher.value, actual);
        case "collapsed":
            return (
                typeof actual === "string" &&
                normalizeWhitespace(actual) === normalizeWhitespace(matcher.value)
            );
        case "contains":
            return typeof actual === "string" && actual.includes(matcher.value);
        case "regex":
            return (
                typeof actual === "string" &&
                new RegExp(matcher.pattern, matcher.flags ?? "").test(actual)
            );
    }
}

/** A short description of a matcher for a failure message. */
export function describeMatcher(matcher: ArgMatcher): string {
    switch (matcher.match) {
        case "exact":
            return brief(matcher.value);
        case "collapsed":
            return `text ${brief(matcher.value)}`;
        case "contains":
            return `text containing ${brief(matcher.value)}`;
        case "regex":
            return `text matching /${matcher.pattern}/${matcher.flags ?? ""}`;
    }
}

/** `value` as compact JSON on one bounded line, for errors and human output that must stay small. */
export function brief(value: unknown, max = 90): string {
    let text: string;

    try {
        text = JSON.stringify(value);
    } catch {
        text = String(value);
    }

    if (text === undefined) {
        text = "undefined";
    }

    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
