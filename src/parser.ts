import type {
	BackreferenceNode,
	CharSetNode,
	GroupNode,
	RootNode,
	SetMember,
	Token,
} from "./ast.js";
import { decodeGroupName, readGroupName } from "./group-name.js";
import { digits, dot, whitespace, wordChars } from "./preset.js";

// Keep original UTF-16 offsets outside the serializable AST.
export const spans = new WeakMap<
	RootNode | Token,
	{ source: string; start: number; end: number }
>();

// ── Constants ─────────────────────────────────────────────────────────────

const MAX_PATTERN_LENGTH = 100_000;
const HYPHEN = 45; // '-' code point
const BACKSLASH = 92; // '\' code point
const CONTROL_LETTER = /^[A-Za-z]$/;
/** Annex B ClassControlLetter or ControlLetter: what an in-class `\cX` accepts. */
const CLASS_CONTROL_LETTER = /^[A-Za-z0-9_]$/;
/** Escapes allowed after a backslash outside a class in u/v mode. */
const UNICODE_ESCAPE = new Set([..."\\^$.*+?()[]{}|/"]);
/** Escapes allowed after a backslash inside a class in u/v mode. */
const UNICODE_CLASS_ESCAPE = new Set([...UNICODE_ESCAPE, "-"]);
/** Escapes allowed after a backslash inside a class in v mode. */
const V_CLASS_ESCAPE = new Set([...UNICODE_CLASS_ESCAPE, ..."&!#%,:;<=>@`~"]);
/** Unescaped characters a v-mode class rejects (outside `\q{...}`). */
const V_CLASS_INVALID = new Set([..."()/{|}"]);
/** Characters a v-mode `\q{...}` string rejects unless escaped. */
const V_STRING_INVALID = new Set([..."()/[]{}-"]);
const OCTAL_DIGIT = /^[0-7]$/;
const DIGIT = /^\d$/;
/** Largest repetition count that `String()` renders as plain decimal digits. */
const MAX_REPETITION_COUNT = Number.MAX_SAFE_INTEGER;

/**
 * Parses a decimal quantifier count into a representable repetition count.
 * `Number()` saturates to Infinity once the digit string exceeds the double
 * range, and values above `MAX_REPETITION_COUNT` are rendered in exponential
 * notation (`1e+21`), which is not valid quantifier syntax. Clamping keeps
 * every count finite and renderable: a count this large can never be
 * satisfied by an input string, while Infinity stays reserved for the
 * open-ended maximum.
 */
function parseRepetitionCount(text: string): number {
	const value = Number(text);
	return Number.isFinite(value) && value <= MAX_REPETITION_COUNT
		? value
		: MAX_REPETITION_COUNT;
}

/**
 * Length of the leading legacy octal escape in `digits`, or 0 when the
 * escape is not octal. Annex B permits at most three digits, and a
 * three-digit escape must start with 0-3 so its value stays at or below
 * 0o377; `\400` is therefore `\40` followed by "0".
 */
function legacyOctalPrefixLength(digits: string): number {
	const first = digits[0];
	if (first === undefined || !OCTAL_DIGIT.test(first)) return 0;
	let length = 1;
	while (
		length < 3 &&
		length < digits.length &&
		OCTAL_DIGIT.test(digits[length]!)
	) {
		length++;
	}
	return length === 3 && first >= "4" ? 2 : length;
}

// ── Errors ────────────────────────────────────────────────────────────────

class ParseError extends SyntaxError {
	constructor(pattern: string, message: string, position?: number) {
		const truncated =
			pattern.length > 60 ? `${pattern.slice(0, 60)}...` : pattern;
		const pos = position !== undefined ? ` at column ${position}` : "";
		super(`Invalid regular expression: /${truncated}/: ${message}${pos}`);
		this.name = "ParseError";
	}
}

/** Pattern syntax mode: unicode-unaware (Annex B), `u`, or `v` (`unicodeSets`). */
type PatternMode = "annexB" | "u" | "v";

const FLAGS = /^[dgimsuvy]*$/;

/**
 * Derives the pattern syntax mode from a flags string. Only `u` and `v`
 * change pattern syntax; `d`, `g`, `i`, `m`, `s`, and `y` are accepted and
 * ignored. Invalid or contradictory flags are rejected the way the `RegExp`
 * constructor rejects them.
 */
export function modeFromFlags(flags = ""): PatternMode {
	if (typeof flags !== "string") {
		throw new TypeError("RegExp flags must be a string");
	}
	if (!FLAGS.test(flags) || new Set(flags).size !== flags.length) {
		throw new SyntaxError(`Invalid regular expression flags: ${flags}`);
	}
	if (flags.includes("u") && flags.includes("v")) {
		throw new SyntaxError(
			"Invalid regular expression flags: u and v cannot be combined",
		);
	}
	if (flags.includes("v")) return "v";
	if (flags.includes("u")) return "u";
	return "annexB";
}

/** Whether the host engine accepts modifier groups such as `(?i:...)`. */
const HOST_SUPPORTS_MODIFIER_GROUPS = (() => {
	try {
		// biome-ignore lint/complexity/useRegexLiterals: older engines reject the literal at parse time
		new RegExp("(?i:a)");
		return true;
	} catch {
		return false;
	}
})();

/** Validates the flags part of a modifier group against the engine grammar. */
function validateModifierFlags(
	pattern: string,
	flags: string,
	position: number,
): void {
	const firstDash = flags.indexOf("-");
	if (firstDash !== -1 && flags.indexOf("-", firstDash + 1) !== -1) {
		throw new ParseError(pattern, "Multiple dashes in flag group", position);
	}
	const additions = firstDash === -1 ? flags : flags.slice(0, firstDash);
	const removals = firstDash === -1 ? "" : flags.slice(firstDash + 1);
	if (additions.length + removals.length === 0) {
		throw new ParseError(pattern, "Invalid flag group", position);
	}
	const seen = new Set<string>();
	for (const flag of additions + removals) {
		if (seen.has(flag)) {
			throw new ParseError(pattern, "Repeated flag in flag group", position);
		}
		seen.add(flag);
	}
}

// ── Escape resolution ─────────────────────────────────────────────────────

const SIMPLE_ESCAPES: Record<string, number> = {
	t: 9,
	n: 10,
	v: 11,
	f: 12,
	r: 13,
};

/**
 * Replaces reference nodes in place. A replacement that expands to several
 * tokens is spliced into its branch. When the reference is a quantifier's
 * child, the quantifier keeps binding to the final replacement token, which
 * is where the escape's last character sits (`\18{2}` repeats only the
 * literal "8").
 */
function substituteReferences(
	node: RootNode | GroupNode,
	replacements: Map<Token, Token[]>,
): void {
	for (const branch of node.branches) {
		for (let i = 0; i < branch.length; i++) {
			const token = branch[i]!;
			const replacement = replacements.get(token);
			if (replacement !== undefined) {
				branch.splice(i, 1, ...replacement);
				i += replacement.length - 1;
				continue;
			}
			if (token.kind === "repetition") {
				const expansion = replacements.get(token.child);
				if (expansion !== undefined) {
					// Replacements always contain at least one token.
					const last = expansion[expansion.length - 1]!;
					token.child = last;
					const leading = expansion.slice(0, -1);
					if (leading.length > 0) {
						branch.splice(i, 0, ...leading);
						i += leading.length;
					}
					continue;
				}
				if (token.child.kind === "group") {
					substituteReferences(token.child, replacements);
				}
				continue;
			}
			if (token.kind === "group") {
				substituteReferences(token, replacements);
			}
		}
	}
}

// ── Tokenizer ─────────────────────────────────────────────────────────────

export function tokenize(pattern: string, flags = ""): RootNode {
	if (typeof pattern !== "string") {
		const received =
			pattern === null
				? "null"
				: Array.isArray(pattern)
					? "array"
					: typeof pattern;
		throw new TypeError(`The pattern must be a string (received ${received})`);
	}
	const mode = modeFromFlags(flags);
	const unicode = mode !== "annexB";
	const vMode = mode === "v";

	if (pattern.length > MAX_PATTERN_LENGTH) {
		throw new RangeError(
			"Regular expression too large (100000 UTF-16 code units maximum)",
		);
	}

	const chars = unicode ? [...pattern] : pattern.split("");
	let pos = 0;
	const offsets = [0];
	for (const c of chars) offsets.push(offsets[offsets.length - 1]! + c.length);
	const root: RootNode = { kind: "root", branches: [[]] };
	spans.set(root, { source: pattern, start: 0, end: pattern.length });
	const groupStack: GroupNode[] = [];
	const dotAllAtRoot = flags.includes("s");
	const dotAllStack: boolean[] = [];
	let dotAll = dotAllAtRoot;

	// Returns the branch that new tokens should be appended to.
	function currentBranch(): Token[] {
		const g = groupStack.length > 0 ? groupStack[groupStack.length - 1]! : root;
		return g.branches[g.branches.length - 1]!;
	}

	const backrefs: {
		node: BackreferenceNode;
		/** Original decimal digits, before numeric rounding. */
		digits: string;
	}[] = [];
	const namedBackrefs: {
		node: BackreferenceNode;
		name: string;
		/** False when the reference ran to the end of the pattern without `>`. */
		closed: boolean;
		/** Annex B fallback: `\k<name>` is the literal text "k<name>". */
		fallback: Token[];
	}[] = [];
	const nameToIndex = new Map<string, number>();
	let groupCount = 0;
	const modifierGroupPrefixes: { start: number; end: number }[] = [];

	function peek(offset = 0): string | undefined {
		return chars[pos + offset];
	}

	function advance(): string {
		return chars[pos++]!;
	}

	function atEnd(): boolean {
		return pos >= chars.length;
	}

	// Decode escapes only after the parser has identified their boundaries.
	// Textual substitution would fuse a reference and an escaped digit.
	function readLiteralEscape(esc: string): number | undefined {
		if (esc === "0" && !DIGIT.test(peek() ?? "")) return 0;
		if (esc !== "x" && esc !== "u") return SIMPLE_ESCAPES[esc];
		if (unicode && esc === "u" && peek() === "{") {
			advance();
			const start = pos;
			while (!atEnd() && /[0-9a-f]/i.test(peek()!)) advance();
			const code = parseInt(chars.slice(start, pos).join(""), 16);
			if (peek() !== "}" || !Number.isFinite(code) || code > 0x10ffff)
				throw new ParseError(pattern, "Invalid Unicode escape");
			advance();
			return code;
		}
		const width = esc === "x" ? 2 : 4;
		const digits = chars.slice(pos, pos + width).join("");
		if (digits.length !== width || !/^[0-9a-f]+$/i.test(digits))
			return undefined;
		pos += width;
		const code = parseInt(digits, 16);
		if (
			unicode &&
			code >= 0xd800 &&
			code <= 0xdbff &&
			peek() === "\\" &&
			peek(1) === "u"
		) {
			const low = chars.slice(pos + 2, pos + 6).join("");
			if (/^d[c-f][0-9a-f]{2}$/i.test(low)) {
				pos += 6;
				return 0x10000 + (code - 0xd800) * 1024 + parseInt(low, 16) - 0xdc00;
			}
		}
		return code;
	}

	// ── Character class parsing ───────────────────────────────────────

	/** True when a backslash escape is legal inside a class in this mode. */
	function classEscapeAllowed(esc: string): boolean {
		if (!unicode) return true;
		return (vMode ? V_CLASS_ESCAPE : UNICODE_CLASS_ESCAPE).has(esc);
	}

	/**
	 * Reads the body of a v-mode `\q{...}` string disjunction. `|` separates
	 * alternatives and every other character is a ClassSetCharacter, so
	 * escapes are resolved here instead of being stored verbatim.
	 */
	function parseClassStringDisjunction(): number[][] {
		const strings: number[][] = [[]];
		while (!atEnd() && peek() !== "}") {
			const ch = advance();
			if (ch === "|") {
				strings.push([]);
				continue;
			}
			if (ch === "\\") {
				if (atEnd())
					throw new ParseError(pattern, "Unterminated \\q{...} escape");
				const esc = advance();
				const current = strings[strings.length - 1]!;
				const literal = readLiteralEscape(esc);
				if (literal !== undefined) {
					current.push(literal);
					continue;
				}
				if (esc === "c") {
					const next = peek();
					if (next === undefined || !CONTROL_LETTER.test(next)) {
						throw new ParseError(pattern, "Invalid Unicode escape");
					}
					advance();
					current.push(next.codePointAt(0)! % 32);
					continue;
				}
				if (esc === "b") {
					current.push(8);
					continue;
				}
				if (!classEscapeAllowed(esc)) {
					throw new ParseError(pattern, "Invalid escape");
				}
				current.push(esc.codePointAt(0)!);
				continue;
			}
			if (V_STRING_INVALID.has(ch)) {
				throw new ParseError(pattern, "Invalid character in character class");
			}
			strings[strings.length - 1]!.push(ch.codePointAt(0)!);
		}
		if (atEnd()) throw new ParseError(pattern, "Unterminated \\q{...} escape");
		advance();
		return strings;
	}

	/**
	 * Assembles the members of a class. In v-mode a body with operators is a
	 * single chain of one operator whose operands are single atoms; `&&` and
	 * `--` cannot be mixed, and a range is not an operand.
	 */
	function buildClassMembers(
		atoms: SetMember[],
		ops: ("subtract" | "intersect")[],
	): SetMember[] {
		if (!vMode || ops.length === 0) return atoms;
		const operator = ops[0]!;
		if (
			atoms.length !== ops.length + 1 ||
			!ops.every((op) => op === operator) ||
			atoms.some((atom) => atom.kind === "range")
		) {
			throw new ParseError(pattern, "Invalid set operation in character class");
		}
		let acc: SetMember = atoms[0]!;
		for (let i = 1; i < atoms.length; i++) {
			acc = { kind: "set_op", operator, left: acc, right: atoms[i]! };
		}
		return [acc];
	}

	function parseCharClass(): CharSetNode {
		let negated = false;
		if (!atEnd() && peek() === "^") {
			negated = true;
			advance();
		}

		const members: SetMember[] = [];
		const ops: ("subtract" | "intersect")[] = [];
		let rangeStart: number | null = null;
		let awaitingRangeEnd = false;
		let foundClosing = false;
		let prevWasEscapedDash = false;
		/** True when the previous member was a set-valued escape or nested class. */
		let prevWasSet = false;

		function flushPending(): void {
			if (rangeStart !== null) {
				members.push({ kind: "char", value: rangeStart });
				rangeStart = null;
			}
			awaitingRangeEnd = false;
		}

		/**
		 * Records that a set-valued escape (`\d`, `\p{...}`, `\q{...}`, a nested
		 * class) was read, and decides what a pending range means around it.
		 *
		 * A set cannot be a range endpoint. Annex B drops the pending range and
		 * keeps the hyphen as a literal member, so `[\d-z]` is `\d`, `-`, `z`.
		 * u/v mode rejects the class outright, which the engine reports as
		 * `Invalid character class`.
		 *
		 * `setStartsRange` is true when a range *begins* at this set, which only
		 * happens when the hyphen precedes it: `[\w-\d]`. That form is also an
		 * error in u/v mode.
		 */
		function acceptSetMember(setStartsRange: boolean): void {
			const hadPendingRange = awaitingRangeEnd;
			flushPending();
			if (unicode && (hadPendingRange || setStartsRange)) {
				throw new ParseError(pattern, "Invalid character class");
			}
			if (hadPendingRange) {
				members.push({ kind: "char", value: HYPHEN });
			}
			prevWasSet = true;
		}

		while (!atEnd()) {
			const c = advance();
			if (c === "]") {
				foundClosing = true;
				const hadPendingRange = awaitingRangeEnd;
				flushPending();
				if (hadPendingRange) {
					// A trailing dash has no range endpoint.
					if (vMode) {
						throw new ParseError(
							pattern,
							"Invalid character in character class",
						);
					}
					members.push({ kind: "char", value: HYPHEN });
				}
				break;
			}

			if (c === "\\") {
				if (atEnd())
					throw new ParseError(pattern, "Unterminated character class");
				const esc = advance();

				// Helper: add a literal escape result (the actual code point)
				const addEscapedChar = (code: number) => {
					if (awaitingRangeEnd && rangeStart !== null) {
						if (rangeStart > code)
							throw new ParseError(
								pattern,
								"Range out of order in character class",
							);
						members.push({ kind: "range", from: rangeStart, to: code });
						rangeStart = null;
						awaitingRangeEnd = false;
					} else {
						flushPending();
						rangeStart = code;
					}
					if (code === HYPHEN) prevWasEscapedDash = true;
					prevWasSet = false;
				};
				const literal = readLiteralEscape(esc);
				if (literal !== undefined) {
					addEscapedChar(literal);
					continue;
				}
				switch (esc) {
					case "d":
						acceptSetMember(false);
						members.push(digits());
						break;
					case "D":
						acceptSetMember(false);
						members.push({ ...digits(), negated: true });
						break;
					case "w":
						acceptSetMember(false);
						members.push(wordChars());
						break;
					case "W":
						acceptSetMember(false);
						members.push({ ...wordChars(), negated: true });
						break;
					case "s":
						acceptSetMember(false);
						members.push(whitespace());
						break;
					case "S":
						acceptSetMember(false);
						members.push({ ...whitespace(), negated: true });
						break;
					case "p":
					case "P": {
						if (!unicode) {
							// Annex B identity escape: `p` plus literal braces.
							addEscapedChar(esc.codePointAt(0)!);
							break;
						}
						acceptSetMember(false);
						if (!atEnd() && peek() === "{") {
							advance();
							let propName = "";
							while (!atEnd() && peek() !== "}") propName += advance();
							if (atEnd())
								throw new ParseError(pattern, "Unterminated \\p{...} escape");
							advance();
							members.push({
								kind: "unicode_property",
								property: propName,
								negated: esc === "P",
							});
						} else {
							throw new ParseError(
								pattern,
								"Invalid property name in character class",
							);
						}
						break;
					}
					case "q": {
						if (!vMode) {
							if (unicode) throw new ParseError(pattern, "Invalid escape");
							// Annex B identity escape: `q` plus literal braces.
							addEscapedChar(esc.codePointAt(0)!);
							break;
						}
						if (atEnd() || peek() !== "{") {
							throw new ParseError(pattern, "Invalid escape");
						}
						advance();
						const strings = parseClassStringDisjunction();
						acceptSetMember(false);
						members.push({ kind: "string_member", strings, negated: false });
						break;
					}
					case "b":
						addEscapedChar(8);
						break;
					case "c": {
						// Annex B accepts a ControlLetter here, plus a decimal digit
						// or `_` (ClassControlLetter). Any other character leaves `\`
						// and `c` as ordinary members.
						const next = peek();
						const controlLetter = unicode
							? CONTROL_LETTER
							: CLASS_CONTROL_LETTER;
						if (next !== undefined && controlLetter.test(next)) {
							addEscapedChar(next.codePointAt(0)! % 32);
							advance();
						} else if (unicode) {
							throw new ParseError(pattern, "Invalid Unicode escape");
						} else {
							addEscapedChar(BACKSLASH);
							// Step back so `c` is read as an ordinary member.
							pos--;
						}
						break;
					}
					default: {
						if (esc === "0") {
							// Only reachable when a digit follows: bare `\0` is resolved
							// by readLiteralEscape.
							if (unicode) {
								throw new ParseError(pattern, "Invalid decimal escape");
							}
							let octal = esc;
							while (
								octal.length < 3 &&
								!atEnd() &&
								OCTAL_DIGIT.test(peek()!)
							) {
								octal += advance();
							}
							addEscapedChar(parseInt(octal, 8));
							break;
						}
						if (OCTAL_DIGIT.test(esc)) {
							if (unicode) {
								throw new ParseError(pattern, "Invalid decimal escape");
							}
							let octal = esc;
							while (
								octal.length < 3 &&
								!atEnd() &&
								OCTAL_DIGIT.test(peek()!)
							) {
								octal += advance();
							}
							const prefix = legacyOctalPrefixLength(octal);
							// Digits past the legacy escape limit are ordinary members.
							pos -= octal.length - prefix;
							addEscapedChar(parseInt(octal.slice(0, prefix), 8));
							break;
						}
						if (!classEscapeAllowed(esc)) {
							throw new ParseError(pattern, "Invalid escape");
						}
						addEscapedChar(esc.codePointAt(0)!);
					}
				}
				continue;
			}

			if (vMode && (c === "-" || c === "&") && !atEnd() && peek() === c) {
				if (c === "-" && prevWasEscapedDash) {
					// An escaped hyphen cannot anchor an operator; keep it literal.
					prevWasEscapedDash = false;
					if (rangeStart !== null) {
						awaitingRangeEnd = true;
					} else {
						members.push({ kind: "char", value: HYPHEN });
					}
					continue;
				}
				flushPending();
				if (members.length === 0) {
					throw new ParseError(
						pattern,
						"Invalid set operation in character class",
					);
				}
				advance();
				ops.push(c === "-" ? "subtract" : "intersect");
				prevWasEscapedDash = false;
				continue;
			}

			prevWasEscapedDash = false;

			// Nested character class: v-mode only; elsewhere `[` is a member.
			if (vMode && c === "[") {
				acceptSetMember(false);
				members.push(parseCharClass());
				continue;
			}

			if (vMode && V_CLASS_INVALID.has(c)) {
				throw new ParseError(pattern, "Invalid character in character class");
			}

			if (c === "-") {
				// An unescaped hyphen separates a range; v-mode rejects the rest.
				if (prevWasSet) {
					// A set-valued escape cannot begin a range in u/v mode. A
					// trailing hyphen is not a range, so it stays valid in u mode.
					const startsRange =
						!atEnd() && peek() !== "]" && peek() !== "-" && peek() !== "&";
					if (unicode && startsRange) {
						throw new ParseError(pattern, "Invalid character class");
					}
					prevWasSet = false;
				}
				if (rangeStart !== null && !awaitingRangeEnd) {
					awaitingRangeEnd = true;
					continue;
				}
				if (vMode) {
					throw new ParseError(pattern, "Invalid character in character class");
				}
			}

			// Regular character
			const code = c.codePointAt(0)!;
			prevWasSet = false;
			if (awaitingRangeEnd && rangeStart !== null) {
				if (rangeStart > code) {
					throw new ParseError(
						pattern,
						"Range out of order in character class",
					);
				}
				members.push({ kind: "range", from: rangeStart, to: code });
				rangeStart = null;
				awaitingRangeEnd = false;
			} else {
				flushPending();
				rangeStart = code;
			}
		}

		if (!foundClosing) {
			throw new ParseError(pattern, "Unterminated character class");
		}

		flushPending();
		return {
			kind: "charset",
			negated,
			members: buildClassMembers(members, ops),
		};
	}

	// ── Quantifier parsing ────────────────────────────────────────────

	function parseQuantifier(): { min: number; max: number } | null {
		const startPos = pos;
		let minStr = "";
		while (!atEnd() && DIGIT.test(peek()!)) minStr += advance();
		if (minStr.length === 0) {
			pos = startPos;
			return null;
		}

		let maxStr = "";
		let hasComma = false;
		if (!atEnd() && peek() === ",") {
			hasComma = true;
			advance();
			while (!atEnd() && DIGIT.test(peek()!)) maxStr += advance();
		}

		if (atEnd() || peek() !== "}") {
			pos = startPos;
			return null;
		}
		advance();

		const min = parseRepetitionCount(minStr);
		let max: number;
		if (maxStr.length > 0) max = parseRepetitionCount(maxStr);
		else if (hasComma) max = Infinity;
		else max = min;

		if (max !== Infinity && min > max) {
			throw new ParseError(pattern, "Numbers out of order in {} quantifier");
		}
		return { min, max };
	}

	/** Consumes a trailing `?` that marks the preceding quantifier as lazy. */
	function consumeLazyFlag(): boolean {
		if (!atEnd() && peek() === "?") {
			advance();
			return false;
		}
		return true;
	}

	function applyQuantifier(min: number, max: number, column: number): void {
		const branch = currentBranch();
		if (branch.length === 0) {
			throw new ParseError(pattern, "Nothing to repeat", column);
		}
		const child = branch.pop()!;
		const greedy = consumeLazyFlag();
		branch.push({ kind: "repetition", min, max, greedy, child });
	}

	// ── Main loop ─────────────────────────────────────────────────────

	while (!atEnd()) {
		const c = advance();
		const col = pos;
		const branch = currentBranch();

		switch (c) {
			case "\\": {
				if (atEnd()) throw new ParseError(pattern, "\\ at end of pattern");
				const esc = advance();

				const literal = readLiteralEscape(esc);
				if (literal !== undefined) {
					branch.push({ kind: "char", value: literal });
					break;
				}
				switch (esc) {
					case "b":
						branch.push({ kind: "position", value: "b" });
						break;
					case "B":
						branch.push({ kind: "position", value: "B" });
						break;
					case "c": {
						// A control escape needs a ControlLetter. Anywhere else the
						// backslash is an ordinary character, so `c` and the next
						// character are parsed as their own atoms.
						const next = peek();
						if (next !== undefined && CONTROL_LETTER.test(next)) {
							branch.push({ kind: "char", value: next.codePointAt(0)! % 32 });
							advance();
						} else if (unicode) {
							throw new ParseError(pattern, "Invalid Unicode escape");
						} else {
							branch.push({ kind: "char", value: BACKSLASH });
							// Step back so `c` is read as an ordinary atom.
							pos--;
						}
						break;
					}
					case "d":
						branch.push(digits());
						break;
					case "D":
						branch.push({ ...digits(), negated: true });
						break;
					case "w":
						branch.push(wordChars());
						break;
					case "W":
						branch.push({ ...wordChars(), negated: true });
						break;
					case "s":
						branch.push(whitespace());
						break;
					case "S":
						branch.push({ ...whitespace(), negated: true });
						break;
					case "p":
					case "P": {
						if (!unicode) {
							// Annex B identity escape: `p` plus literal braces.
							branch.push({ kind: "char", value: esc.codePointAt(0)! });
							break;
						}
						if (!atEnd() && peek() === "{") {
							advance();
							let propName = "";
							while (!atEnd() && peek() !== "}") propName += advance();
							if (atEnd())
								throw new ParseError(pattern, "Unterminated \\p{...} escape");
							advance();
							branch.push({
								kind: "unicode_property",
								property: propName,
								negated: esc === "P",
							});
						} else {
							throw new ParseError(pattern, "Invalid property name");
						}
						break;
					}
					case "q": {
						// `\q{...}` is a v-mode class-only construct.
						if (unicode) throw new ParseError(pattern, "Invalid escape");
						branch.push({ kind: "char", value: esc.codePointAt(0)! });
						break;
					}
					case "k": {
						if (!atEnd() && peek() === "<") {
							// The name is not validated here. In Annex B a pattern with no
							// named groups treats `\k<...>` as literal source text, and the
							// engine then never inspects the name, so `\k<1>` matches the
							// characters `k<1>` verbatim. Whether the name must be valid is
							// decided after the whole pattern is known.
							advance();
							const nameStart = pos;
							while (!atEnd() && peek() !== ">") advance();
							const rawName = chars.slice(nameStart, pos).join("");
							const closed = !atEnd();
							if (closed) advance();
							const ref: BackreferenceNode = {
								kind: "backreference",
								index: 0,
							};
							branch.push(ref);
							namedBackrefs.push({
								node: ref,
								name: rawName,
								closed,
								// Annex B: the literal text "k" followed by the angle brackets.
								fallback: [
									{ kind: "char", value: 107 },
									...[...`<${rawName}>`].map(
										(ch): Token => ({
											kind: "char",
											value: ch.codePointAt(0)!,
										}),
									),
								],
							});
						} else if (unicode) {
							throw new ParseError(pattern, "Invalid named reference");
						} else {
							branch.push({ kind: "char", value: 107 });
						}
						break;
					}
					default: {
						if (DIGIT.test(esc)) {
							if (esc === "0") {
								// Only reachable when a digit follows: bare `\0` is resolved
								// by readLiteralEscape.
								if (unicode) {
									throw new ParseError(pattern, "Invalid decimal escape");
								}
								let octal = esc;
								let count = 0;
								while (!atEnd() && OCTAL_DIGIT.test(peek()!) && count < 2) {
									octal += advance();
									count++;
								}
								branch.push({ kind: "char", value: parseInt(octal, 8) });
							} else {
								let digitsStr = esc;
								while (!atEnd() && DIGIT.test(peek()!)) digitsStr += advance();
								const value = parseInt(digitsStr, 10);
								const ref: BackreferenceNode = {
									kind: "backreference",
									index: value,
								};
								branch.push(ref);
								backrefs.push({ node: ref, digits: digitsStr });
							}
						} else if (unicode && !UNICODE_ESCAPE.has(esc)) {
							throw new ParseError(pattern, "Invalid escape");
						} else {
							branch.push({ kind: "char", value: esc.codePointAt(0)! });
						}
					}
				}
				break;
			}

			case "^":
				branch.push({ kind: "position", value: "^" });
				break;
			case "$":
				branch.push({ kind: "position", value: "$" });
				break;
			case ".":
				branch.push(
					dotAll ? { kind: "charset", negated: true, members: [] } : dot(),
				);
				break;
			case "[":
				branch.push(parseCharClass());
				break;

			case "(": {
				const group: GroupNode = {
					kind: "group",
					capturing: true,
					branches: [[]],
				};

				if (!atEnd() && peek() === "?") {
					advance();
					if (atEnd()) throw new ParseError(pattern, "Invalid group", pos);
					const mod = advance();
					group.capturing = false;

					if (mod === ":") {
						// non-capturing
					} else if (mod === "=") {
						group.lookahead = true;
					} else if (mod === "!") {
						group.negatedLookahead = true;
					} else if (mod === "<") {
						if (atEnd()) throw new ParseError(pattern, "Invalid group", pos);
						const next = peek()!;
						if (next === "=") {
							advance();
							group.lookbehind = true;
						} else if (next === "!") {
							advance();
							group.negatedLookbehind = true;
						} else {
							group.capturing = true;
							const parsed = readGroupName(chars, pos);
							if (parsed.kind !== "name") {
								// The engine reports every malformed name, including one that
								// runs to the end of the pattern, as an invalid name.
								throw new ParseError(
									pattern,
									`Invalid capture group name, character '${peek() ?? ""}' after '<'`,
									pos,
								);
							}
							pos = parsed.endIndex + 1;
							if (nameToIndex.has(parsed.name)) {
								throw new ParseError(pattern, "Duplicate capture group name");
							}
							group.name = parsed.name;
						}
					} else if (/[ims-]/.test(mod)) {
						let flagStr = mod;
						while (!atEnd() && /[ims-]/.test(peek()!)) flagStr += advance();
						// The engine has no standalone modifier form: `(?i)` is invalid and
						// only `(?i:...)` scopes the flags.
						if (atEnd() || peek() !== ":") {
							throw new ParseError(pattern, "Invalid group", pos);
						}
						advance();
						validateModifierFlags(pattern, flagStr, pos);
						if (!HOST_SUPPORTS_MODIFIER_GROUPS) {
							const start = offsets[col - 1]!;
							modifierGroupPrefixes.push({
								start,
								end: start + flagStr.length + 3,
							});
						}
						group.modifiers = flagStr;
					} else {
						throw new ParseError(
							pattern,
							`Invalid group, character '${mod}' after '?'`,
							pos,
						);
					}
				}

				if (group.capturing) {
					groupCount++;
					if (group.name) nameToIndex.set(group.name, groupCount);
				}

				branch.push(group);
				dotAllStack.push(dotAll);
				if (group.modifiers) {
					const dash = group.modifiers.indexOf("-");
					const additions =
						dash === -1 ? group.modifiers : group.modifiers.slice(0, dash);
					const removals = dash === -1 ? "" : group.modifiers.slice(dash + 1);
					if (additions.includes("s")) dotAll = true;
					if (removals.includes("s")) dotAll = false;
				}
				groupStack.push(group);
				break;
			}

			case ")": {
				if (groupStack.length === 0) {
					throw new ParseError(pattern, "Unmatched )", col);
				}
				const closed = groupStack.pop()!;
				spans.get(closed)!.end = offsets[pos]!;
				dotAll = dotAllStack.pop() ?? dotAllAtRoot;
				break;
			}

			case "|": {
				const g =
					groupStack.length > 0 ? groupStack[groupStack.length - 1]! : root;
				g.branches.push([]);
				break;
			}

			case "{": {
				const q = parseQuantifier();
				if (q) applyQuantifier(q.min, q.max, col);
				else if (unicode) {
					throw new ParseError(pattern, "Incomplete quantifier", col);
				} else branch.push({ kind: "char", value: 123 });
				break;
			}

			case "?": {
				const prev = branch[branch.length - 1];
				if (prev && prev.kind === "repetition" && prev.greedy) {
					prev.greedy = false;
				} else if (prev && prev.kind === "repetition" && !prev.greedy) {
					throw new ParseError(pattern, "Nothing to repeat", col);
				} else if (branch.length === 0) {
					throw new ParseError(pattern, "Nothing to repeat", col);
				} else {
					const child = branch.pop()!;
					const greedy = consumeLazyFlag();
					branch.push({ kind: "repetition", min: 0, max: 1, greedy, child });
				}
				break;
			}

			case "*": {
				if (branch.length === 0)
					throw new ParseError(pattern, "Nothing to repeat", col);
				const prev = branch[branch.length - 1]!;
				if (prev.kind === "repetition")
					throw new ParseError(pattern, "Nothing to repeat", col);
				const child = branch.pop()!;
				const greedy = consumeLazyFlag();
				branch.push({
					kind: "repetition",
					min: 0,
					max: Infinity,
					greedy,
					child,
				});
				break;
			}

			case "+": {
				if (branch.length === 0)
					throw new ParseError(pattern, "Nothing to repeat", col);
				const prev = branch[branch.length - 1]!;
				if (prev.kind === "repetition")
					throw new ParseError(pattern, "Nothing to repeat", col);
				const child = branch.pop()!;
				const greedy = consumeLazyFlag();
				branch.push({
					kind: "repetition",
					min: 1,
					max: Infinity,
					greedy,
					child,
				});
				break;
			}

			case "]":
			case "}": {
				// Unescaped `]` and `}` are literals only in unicode-unaware patterns.
				if (unicode) {
					throw new ParseError(pattern, "Lone quantifier brackets", col);
				}
				branch.push({ kind: "char", value: c.codePointAt(0)! });
				break;
			}

			default:
				branch.push({ kind: "char", value: c.codePointAt(0)! });
		}
		const token = branch.at(-1);
		if (token && c !== ")" && c !== "|") {
			const child =
				token.kind === "repetition" ? spans.get(token.child) : undefined;
			spans.set(token, {
				source: pattern,
				start: child?.start ?? offsets[col - 1]!,
				end: offsets[pos]!,
			});
		}
	}

	if (groupStack.length > 0) {
		throw new ParseError(pattern, "Unterminated group");
	}

	// Resolve references once the whole pattern is known: a numeric escape is
	// a backreference only when the pattern defines enough capturing groups.
	// Replacements are keyed by node identity so a quantifier wrapped around
	// the reference keeps its binding.
	const replacements = new Map<Token, Token[]>();

	for (const { node, name, closed, fallback } of namedBackrefs) {
		if (!closed) {
			// A reference with no closing `>` is never a valid name in any mode.
			throw new ParseError(pattern, "Invalid capture group name");
		}
		const decoded = decodeGroupName([...name]);
		const groupIdx = decoded === null ? undefined : nameToIndex.get(decoded);
		if (groupIdx !== undefined) {
			replacements.set(node, [{ kind: "backreference", index: groupIdx }]);
			continue;
		}
		// Annex B: with no named groups anywhere in the pattern, `\k<name>` is
		// literal source text and its name is never inspected. u/v mode and
		// patterns that do define named groups require a well-formed name.
		if (unicode || nameToIndex.size > 0) {
			throw new ParseError(pattern, "Invalid capture group name");
		}
		replacements.set(node, fallback);
	}

	for (const { node, digits } of backrefs) {
		if (groupCount >= node.index) continue;
		if (unicode) {
			// u/v mode has no octal fallback: the escape must name a group.
			throw new ParseError(pattern, "Invalid escape");
		}
		// The digits are re-read from the source text, not from `node.index`:
		// numbers above 2^53 round, so stringifying the index would invent
		// digits that never appeared in the pattern.
		const octalLength = legacyOctalPrefixLength(digits);
		const replacement: Token[] = [];
		if (octalLength > 0) {
			replacement.push({
				kind: "char",
				value: parseInt(digits.slice(0, octalLength), 8),
			});
		}
		for (let j = octalLength; j < digits.length; j++) {
			replacement.push({ kind: "char", value: digits.charCodeAt(j) });
		}
		replacements.set(node, replacement);
	}

	substituteReferences(root, replacements);

	// The host engine is the acceptance oracle for JavaScript syntax. Compiling
	// here does not execute the pattern; it closes any acceptance gap left by the
	// handwritten grammar while preserving its more specific parse errors.
	if (modifierGroupPrefixes.length === 0) {
		new RegExp(pattern, flags);
		return root;
	}
	// Runtimes whose engine predates modifier groups cannot compile them. Their
	// syntax was validated above, so validate the rest of the pattern with each
	// modifier group replaced by a noncapturing group.
	modifierGroupPrefixes.sort((a, b) => a.start - b.start);
	let validationPattern = "";
	let cursor = 0;
	for (const { start, end } of modifierGroupPrefixes) {
		validationPattern += `${pattern.slice(cursor, start)}(?:`;
		cursor = end;
	}
	validationPattern += pattern.slice(cursor);
	try {
		new RegExp(validationPattern, flags);
	} catch (err) {
		if (!(err instanceof SyntaxError)) throw err;
		const marker = "/: ";
		const at = err.message.lastIndexOf(marker);
		const reason =
			at === -1 ? err.message : err.message.slice(at + marker.length);
		throw new ParseError(pattern, reason);
	}

	return root;
}
