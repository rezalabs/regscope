// ── Group names ───────────────────────────────────────────────────────────
//
// A capture group name is a RegExpIdentifierName: it starts with ID_Start, `$`,
// or `_`, and continues with ID_Continue, `$`, ZWNJ, or ZWJ. Escape sequences
// appear as \uHHHH or \u{H...} and are resolved *before* the identifier check,
// so `(?<\u0041>x)` names the group `A`. `\xHH`, octal, and `\c` escapes are
// not legal inside a name; the engine reports them as invalid names.
//
// ID_Start and ID_Continue are evaluated with the host engine's Unicode tables
// rather than embedded copies. Those sets are tens of thousands of code points
// and change with each Unicode version, so a bundled copy would drift from the
// engine that ultimately compiles the pattern. The lookup runs only while
// reading a group name, never on the general tokenizing path.

const ID_START = /^\p{ID_Start}$/u;
const ID_CONTINUE = /^\p{ID_Continue}$/u;

/** True when `char` may start a group name. */
function isNameStart(char: string): boolean {
	return char === "$" || char === "_" || ID_START.test(char);
}

/** True when `char` may continue a group name. */
function isNameChar(char: string): boolean {
	return (
		char === "$" ||
		char === "_" ||
		char === "\u200c" ||
		char === "\u200d" ||
		ID_CONTINUE.test(char)
	);
}

/** Result of reading one escaping or literal step of a group name. */
type GroupNameStep =
	| { kind: "char"; value: string; consumed: number }
	| { kind: "invalid" };

/**
 * Reads one step of a group name from `chars` starting at `index`.
 *
 * `consumed` is the number of entries read from `chars`, so the caller
 * advances past the whole escape rather than one character. A `\u` escape that
 * is malformed or out of range is reported as invalid, matching the engine's
 * `Invalid Unicode escape` / `Invalid capture group name` outcome.
 */
function readGroupNameStep(
	chars: readonly string[],
	index: number,
): GroupNameStep {
	const char = chars[index];
	if (char === undefined) return { kind: "invalid" };
	if (char !== "\\") return { kind: "char", value: char, consumed: 1 };

	const marker = chars[index + 1];
	if (marker !== "u") return { kind: "invalid" };

	if (chars[index + 2] === "{") {
		let digits = "";
		let cursor = index + 3;
		while (chars[cursor] !== undefined && chars[cursor] !== "}") {
			digits += chars[cursor];
			cursor++;
		}
		if (chars[cursor] !== "}" || !/^[0-9A-Fa-f]{1,6}$/.test(digits)) {
			return { kind: "invalid" };
		}
		const code = parseInt(digits, 16);
		if (code > 0x10ffff) return { kind: "invalid" };
		return {
			kind: "char",
			value: String.fromCodePoint(code),
			consumed: cursor - index + 1,
		};
	}

	const hex = chars.slice(index + 2, index + 6).join("");
	if (!/^[0-9A-Fa-f]{4}$/.test(hex)) return { kind: "invalid" };
	return {
		kind: "char",
		value: String.fromCharCode(parseInt(hex, 16)),
		consumed: 6,
	};
}

/**
 * Decodes a complete group name from `chars`, which must contain exactly the
 * name and nothing else. Returns null when the text is not a valid
 * RegExpIdentifierName. Used for `\k<...>` names, whose raw source text is
 * kept verbatim for the Annex B literal fallback while the decoded name is
 * what identifies the group.
 */
export function decodeGroupName(chars: readonly string[]): string | null {
	let cursor = 0;
	let name = "";

	const first = readGroupNameStep(chars, cursor);
	if (first.kind === "invalid") return null;
	if (!isNameStart(first.value)) return null;
	name += first.value;
	cursor += first.consumed;

	while (cursor < chars.length) {
		const step = readGroupNameStep(chars, cursor);
		if (step.kind === "invalid") return null;
		if (!isNameChar(step.value)) return null;
		name += step.value;
		cursor += step.consumed;
	}

	return name;
}

/**
 * Reads a complete group name starting at `index` and stopping before `>`.
 *
 * Returns the decoded name and the index of the terminating `>`. Every
 * character, including ones produced by `\u` escapes, is checked against the
 * identifier grammar.
 */
export function readGroupName(
	chars: readonly string[],
	index: number,
):
	| { kind: "name"; name: string; endIndex: number }
	| { kind: "invalid" }
	| { kind: "unterminated" } {
	let cursor = index;
	let name = "";

	const first = readGroupNameStep(chars, cursor);
	if (first.kind === "invalid") return { kind: "invalid" };
	if (!isNameStart(first.value)) return { kind: "invalid" };
	name += first.value;
	cursor += first.consumed;

	while (cursor < chars.length && chars[cursor] !== ">") {
		const step = readGroupNameStep(chars, cursor);
		if (step.kind === "invalid") return { kind: "invalid" };
		if (!isNameChar(step.value)) return { kind: "invalid" };
		name += step.value;
		cursor += step.consumed;
	}

	if (cursor >= chars.length) return { kind: "unterminated" };
	return { kind: "name", name, endIndex: cursor };
}
