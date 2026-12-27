import type { CharSetNode, Node, SetMember, Token } from "./ast.js";
import {
	DIGITS_LOOKUP,
	LINE_TERMINATORS_LOOKUP,
	type SetLookup,
	WHITESPACE_LOOKUP,
	WORD_CHARS_LOOKUP,
} from "./preset.js";

// ── Character escaping ────────────────────────────────────────────────────

// Code points that must be escaped inside a character class, and why.
const CARET = 0x5e; // ^ would start a negated class
const BACKSLASH = 0x5c; // \ would start an escape sequence
const RBRACKET = 0x5d; // ] would close the class
const HYPHEN = 0x2d; // - would denote a range
const LBRACKET = 0x5b; // [ would start a nested class
const AMPERSAND = 0x26; // && is the v-mode intersection operator; \& is invalid in u-mode
const LPAREN = 0x28; // ( is reserved in v-mode classes
const RPAREN = 0x29; // ) is reserved in v-mode classes
const LBRACE = 0x7b; // { is reserved in v-mode classes
const RBRACE = 0x7d; // } is reserved in v-mode classes
const PIPE = 0x7c; // | is reserved in v-mode classes
const SLASH = 0x2f; // / is reserved in v-mode classes

/**
 * Returns the string representation of a code point for use inside a
 * character class. Characters that are reserved in some syntax mode are
 * escaped so the output is valid in Annex B, u, and v mode alike.
 */
// A pair of these characters is reserved by the v grammar. Hex escapes
// remain legal in every mode, even when rendering nested string members.
function escapePairs(text: string): string {
	return text.replace(/([!#$%&*+,.:;<=>?@^~\x60])\1+/g, (run) =>
		`\\x${run.charCodeAt(0).toString(16)}`.repeat(run.length),
	);
}
function setChar(cp: number): string {
	if (cp === CARET) return "\\^";
	if (cp === BACKSLASH) return "\\\\";
	if (cp === RBRACKET) return "\\]";
	if (cp === HYPHEN) return "\\-";
	if (cp === LBRACKET) return "\\[";
	if (cp === AMPERSAND) return "\\x26";
	if (cp === LPAREN) return "\\(";
	if (cp === RPAREN) return "\\)";
	if (cp === LBRACE) return "\\{";
	if (cp === RBRACE) return "\\}";
	if (cp === PIPE) return "\\|";
	if (cp === SLASH) return "\\/";
	return String.fromCodePoint(cp);
}

// Characters that must be escaped outside a character class.
// [ and ] must be escaped: bare [ starts a class, and bare ] is literal only
// in unicode-unaware patterns. { } must be escaped because bare { starts a
// quantifier. Escaping all of them keeps generated output valid in every mode.
const METACHAR_REGEX = /[[\]\\{}$^.|?*+()]/;

/**
 * Returns the string representation of a code point for use outside a
 * character class, escaping special regex metacharacters.
 */
function literalChar(cp: number): string {
	const ch = String.fromCodePoint(cp);
	if (METACHAR_REGEX.test(ch)) return `\\${ch}`;
	return ch;
}

// ── Set comparison ────────────────────────────────────────────────────────

/**
 * Checks if a character set matches a predefined lookup for shorthand
 * optimization (e.g., output \d instead of [0-9]).
 */
function matchesLookup(members: SetMember[], lookup: SetLookup): boolean {
	if (members.length !== lookup.size) return false;
	const seen = new Set<string>();
	for (const m of members) {
		if (m.kind !== "char" && m.kind !== "range") return false; // nested set or unicode property
		const key = m.kind === "char" ? String(m.value) : `${m.from}-${m.to}`;
		if (seen.has(key) || !lookup.entries.has(key)) return false;
		seen.add(key);
	}
	return true;
}

// Characters that must stay escaped inside a v-mode `\q{...}` string.
const Q_STRING_ESCAPE = /[[\]{}()/|\\-]/;

/** Shorthand escape for a set that exactly matches a predefined set. */
function setShorthand(set: CharSetNode): string | null {
	const { members, negated } = set;
	if (matchesLookup(members, DIGITS_LOOKUP)) return negated ? "\\D" : "\\d";
	if (matchesLookup(members, WORD_CHARS_LOOKUP)) return negated ? "\\W" : "\\w";
	if (matchesLookup(members, WHITESPACE_LOOKUP)) return negated ? "\\S" : "\\s";
	return null;
}

// ── Set member rendering ──────────────────────────────────────────────────

function renderSetMember(m: SetMember): string {
	switch (m.kind) {
		case "char":
			return setChar(m.value);
		case "range":
			return `${setChar(m.from)}-${setChar(m.to)}`;
		case "unicode_property":
			return `\\${m.negated ? "P" : "p"}{${m.property}}`;
		case "charset":
			return renderNestedSet(m);
		case "string_member": {
			if (m.strings.length === 0) return "\\q{}";
			const parts = m.strings.map((s) =>
				s
					.map((cp) => {
						const ch = String.fromCodePoint(cp);
						// Unescaped reserved characters would end or split the string.
						return Q_STRING_ESCAPE.test(ch) ? `\\${ch}` : ch;
					})
					.join(""),
			);
			return `\\q{${parts.map(escapePairs).join("|")}}`;
		}
		case "set_op": {
			const renderOp = (op: SetMember): string => {
				// Characters, string members, and nested sets are valid operands
				// on their own: nested sets render a shorthand or a bracketed
				// class, never a bare body.
				if (
					op.kind === "char" ||
					op.kind === "string_member" ||
					op.kind === "charset"
				) {
					return renderSetMember(op);
				}
				// Ranges, properties, and nested set ops need brackets.
				return `[${renderSetMember(op)}]`;
			};
			return `${renderOp(m.left)}${m.operator === "subtract" ? "--" : "&&"}${renderOp(m.right)}`;
		}
		default:
			throw new Error(
				`Unknown set member kind: ${(m as { kind: string }).kind}`,
			);
	}
}

/**
 * Reconstructs a character class node into its regex string representation.
 */
function renderCharSet(set: CharSetNode, nested = false): string {
	const { members, negated } = set;

	// Shorthand detection: if a set exactly matches a predefined set,
	// output the shorthand escape instead of the expanded form.
	if (!nested) {
		const shorthand = setShorthand(set);
		if (shorthand !== null) return shorthand;
		if (
			set.fromDot &&
			negated &&
			matchesLookup(members, LINE_TERMINATORS_LOOKUP)
		)
			return ".";
	}

	// Check atom boundaries only. Applying replacements to a rendered
	// expression would also rewrite real set operators such as &&.
	const content = members
		.map((m, index) => {
			const next = members[index + 1];
			const end =
				m.kind === "range" ? m.to : m.kind === "char" ? m.value : null;
			const start =
				next?.kind === "range"
					? next.from
					: next?.kind === "char"
						? next.value
						: null;
			if (
				end !== null &&
				end === start &&
				/[!#$%&*+,.:;<=>?@^~\x60]/.test(String.fromCodePoint(end))
			) {
				const prefix = m.kind === "range" ? `${setChar(m.from)}-` : "";
				return `${prefix}\\x${end.toString(16)}`;
			}
			return renderSetMember(m);
		})
		.join("");
	const body = `${negated ? "^" : ""}${content}`;
	return nested ? body : `[${body}]`;
}

/**
 * Renders a charset that is a member of another charset. The output must be
 * self-contained: a shorthand escape or a bracketed nested class. Inlining a
 * negated body would negate the enclosing class (or turn `^` into a literal)
 * instead of negating the member.
 */
function renderNestedSet(set: CharSetNode): string {
	const shorthand = setShorthand(set);
	if (shorthand !== null) return shorthand;
	return `[${renderCharSet(set, true)}]`;
}

// ── Token rendering ───────────────────────────────────────────────────────

function renderBranch(tokens: Token[]): string {
	return tokens
		.map((token, index) => {
			const text = renderToken(token);
			// A decimal immediately after a reference would extend its index.
			if (tokens[index - 1]?.kind === "backreference" && /^[0-9]/.test(text)) {
				return `\\x${text.charCodeAt(0).toString(16)}${text.slice(1)}`;
			}
			return text;
		})
		.join("");
}

function renderBranches(branches: Token[][]): string {
	return branches.map((b: Token[]) => renderBranch(b)).join("|");
}

function renderToken(token: Token): string {
	switch (token.kind) {
		case "char":
			return literalChar(token.value);

		case "position":
			if (token.value === "^" || token.value === "$") {
				return token.value;
			}
			return `\\${token.value}`;

		case "backreference":
			return `\\${token.index}`;

		case "unicode_property":
			return `\\${token.negated ? "P" : "p"}{${token.property}}`;

		case "charset":
			return renderCharSet(token);

		case "repetition": {
			const { min, max, greedy, child } = token;
			let suffix: string;
			if (min === 0 && max === 1) suffix = "?";
			else if (min === 1 && max === Infinity) suffix = "+";
			else if (min === 0 && max === Infinity) suffix = "*";
			else if (max === Infinity) suffix = `{${min},}`;
			else if (min === max) suffix = `{${min}}`;
			else suffix = `{${min},${max}}`;
			return `${renderToken(child)}${suffix}${greedy ? "" : "?"}`;
		}

		case "group": {
			let prefix: string;
			if (token.modifiers) {
				prefix = `?${token.modifiers}:`;
			} else if (token.lookbehind) {
				prefix = "?<=";
			} else if (token.negatedLookbehind) {
				prefix = "?<!";
			} else if (token.lookahead) {
				prefix = "?=";
			} else if (token.negatedLookahead) {
				prefix = "?!";
			} else if (token.name) {
				prefix = `?<${token.name}>`;
			} else if (!token.capturing) {
				prefix = "?:";
			} else {
				prefix = "";
			}
			return `(${prefix}${renderBranches(token.branches)})`;
		}

		default:
			throw new Error(`Unknown token kind: ${(token as Token).kind}`);
	}
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * Reconstructs a regex pattern string from an AST node.
 * This is the inverse of `tokenize()`.
 */
export function generate(node: Node): string {
	if (node.kind === "root") {
		return renderBranches(node.branches);
	}
	return renderToken(node);
}
