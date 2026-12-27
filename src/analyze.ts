import type { CharSetNode, Node, SetMember, Token } from "./ast.js";
import { spans } from "./parser.js";

// ── Types ─────────────────────────────────────────────────────────────────

export type Severity = "none" | "low" | "high" | "critical";

export type FindingCode =
	| "nested-repetition"
	| "overlapping-alternatives"
	| "sequential-overlap"
	| "repetition-limit";
export type Finding = {
	code: FindingCode;
	message: string;
	severity: Exclude<Severity, "none">;
	start: number | null;
	end: number | null;
	fragment: string | null;
};
export type AnalysisError = {
	code:
		| "invalid-syntax"
		| "invalid-options"
		| "too-complex"
		| "analysis-failed";
	message: string;
};
export type AnalysisResult = {
	findings: Finding[];
	semanticChange: boolean;

	reasons: string[];
	starHeight: number;
	repCount: number;
	hasAlternationReDoS: boolean;
	hasSequentialOverlap: boolean;
	anchored: boolean;
	hasStaticSuffix: boolean;
} & (
	| {
			status: "error";
			safe: false;
			error: AnalysisError;
			severity: "none";
			fix: null;
	  }
	| { status: "safe"; safe: true; error: null; severity: "none"; fix: null }
	| {
			status: "unsafe";
			safe: false;
			error: null;
			severity: Exclude<Severity, "none">;
			fix: string | null;
	  }
);

export type AnalyzeOptions = {
	limit?: number;
	/**
	 * True when the pattern is matched with the `i` flag, including when a
	 * `RegExp` supplied it to `inspect()` or `fix()`. Character overlap is then
	 * computed over the code points the engine folds together, so a pair such
	 * as `a` and `A` counts as one overlapping domain.
	 */
	ignoreCase?: boolean;
};

/**
 * Default value for AnalyzeOptions.limit: the maximum number of
 * repetitions a pattern may contain before it is flagged.
 */
const DEFAULT_REPETITION_LIMIT = 25;

// ── Token leaf extraction ─────────────────────────────────────────────────

type PatternMode = "" | "u" | "v";

type MatchingContext = {
	ignoreCase: boolean;
	mode: PatternMode;
};

type LocatedToken = {
	token: Token;
	context: MatchingContext;
};

/** Applies a group's inline modifiers to the matching context of its contents. */
function withModifiers(
	context: MatchingContext,
	modifiers: string | undefined,
): MatchingContext {
	if (!modifiers) return context;
	const dash = modifiers.indexOf("-");
	const additions = dash === -1 ? modifiers : modifiers.slice(0, dash);
	const removals = dash === -1 ? "" : modifiers.slice(dash + 1);
	return {
		...context,
		ignoreCase: removals.includes("i")
			? false
			: additions.includes("i")
				? true
				: context.ignoreCase,
	};
}

function getFirstLeaf(
	node: Token,
	context: MatchingContext,
): LocatedToken | null {
	if (
		node.kind === "char" ||
		node.kind === "charset" ||
		node.kind === "unicode_property"
	)
		return { token: node, context };
	if (node.kind === "repetition") return getFirstLeaf(node.child, context);
	if (node.kind === "group") {
		const firstBranch = node.branches[0];
		if (firstBranch && firstBranch.length > 0) {
			return getFirstLeaf(
				firstBranch[0]!,
				withModifiers(context, node.modifiers),
			);
		}
		return null;
	}
	return null;
}

function getAllFirstLeaves(
	node: Token,
	context: MatchingContext,
): LocatedToken[] {
	if (
		node.kind === "char" ||
		node.kind === "charset" ||
		node.kind === "unicode_property"
	)
		return [{ token: node, context }];
	if (node.kind === "repetition") return getAllFirstLeaves(node.child, context);
	if (node.kind === "group") {
		const leaves: LocatedToken[] = [];
		const childContext = withModifiers(context, node.modifiers);
		for (const branch of node.branches) {
			if (branch.length > 0) {
				leaves.push(...getAllFirstLeaves(branch[0]!, childContext));
			}
		}
		return leaves;
	}
	return [];
}

function isNonOptional(node: Token): boolean {
	if (
		node.kind === "char" ||
		node.kind === "charset" ||
		node.kind === "unicode_property"
	)
		return true;
	if (node.kind === "position" || node.kind === "backreference") return false;
	if (node.kind === "repetition")
		return node.min >= 1 && isNonOptional(node.child);
	if (node.kind === "group") {
		if (
			node.lookahead ||
			node.negatedLookahead ||
			node.lookbehind ||
			node.negatedLookbehind
		)
			return false;
		for (const branch of node.branches) {
			if (branch.length === 0 || !isNonOptional(branch[0]!)) return false;
		}
		return node.branches.length > 0;
	}
	return false;
}

// ── Character set overlap ─────────────────────────────────────────────────

/**
 * A code point range that a token can match, inclusive at both ends. A token
 * whose matching set cannot be enumerated returns null instead, and every
 * caller resolves null as "may overlap": an unprovable exclusion must never
 * hide a real overlap.
 */
type Interval = { from: number; to: number };

const MAX_CODE_POINT = 0x10ffff;
const ASCII_MAX = 0x7f;
const ASCII_UPPER_A = 0x41;
const ASCII_UPPER_Z = 0x5a;
const ASCII_LOWER_A = 0x61;
const ASCII_LOWER_Z = 0x7a;
const CASE_OFFSET = 0x20;

/** Sorts and merges overlapping or adjacent intervals. */
function normalizeIntervals(intervals: Interval[]): Interval[] {
	const sorted = [...intervals].sort((a, b) => a.from - b.from);
	const merged: Interval[] = [];
	for (const interval of sorted) {
		const last = merged[merged.length - 1];
		if (last && interval.from <= last.to + 1) {
			last.to = Math.max(last.to, interval.to);
		} else {
			merged.push({ ...interval });
		}
	}
	return merged;
}

/** The code points outside `intervals`, within the Unicode code space. */
function complementIntervals(intervals: Interval[]): Interval[] {
	const gaps: Interval[] = [];
	let cursor = 0;
	for (const interval of normalizeIntervals(intervals)) {
		if (interval.from > cursor) {
			gaps.push({ from: cursor, to: interval.from - 1 });
		}
		cursor = Math.max(cursor, interval.to + 1);
	}
	if (cursor <= MAX_CODE_POINT) {
		gaps.push({ from: cursor, to: MAX_CODE_POINT });
	}
	return gaps;
}

function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
	const result: Interval[] = [];
	for (const interval of normalizeIntervals(a)) {
		let segments: Interval[] = [interval];
		for (const cut of normalizeIntervals(b)) {
			const next: Interval[] = [];
			for (const segment of segments) {
				if (cut.to < segment.from || cut.from > segment.to) {
					next.push(segment);
					continue;
				}
				if (cut.from > segment.from) {
					next.push({ from: segment.from, to: cut.from - 1 });
				}
				if (cut.to < segment.to) {
					next.push({ from: cut.to + 1, to: segment.to });
				}
			}
			segments = next;
		}
		result.push(...segments);
	}
	return result;
}

function intervalsIntersect(a: Interval[], b: Interval[]): boolean {
	return a.some((x) => b.some((y) => x.from <= y.to && y.from <= x.to));
}

/**
 * Adds the code points a range matches under the `i` flag. JavaScript folds
 * ASCII case, and non-ASCII folding depends on the Unicode tables and the
 * syntax mode, so a range that reaches past ASCII returns null and forces a
 * conservative overlap instead of a guess.
 */
function foldAsciiRange(from: number, to: number): Interval[] | null {
	if (to > ASCII_MAX) return null;
	const folded: Interval[] = [{ from, to }];
	const lowerStart = Math.max(from, ASCII_LOWER_A);
	const lowerEnd = Math.min(to, ASCII_LOWER_Z);
	if (lowerStart <= lowerEnd) {
		folded.push({
			from: lowerStart - CASE_OFFSET,
			to: lowerEnd - CASE_OFFSET,
		});
	}
	const upperStart = Math.max(from, ASCII_UPPER_A);
	const upperEnd = Math.min(to, ASCII_UPPER_Z);
	if (upperStart <= upperEnd) {
		folded.push({
			from: upperStart + CASE_OFFSET,
			to: upperEnd + CASE_OFFSET,
		});
	}
	return folded;
}

/** Intervals a member contributes to single-code-point membership, or null. */
function memberIntervals(
	m: SetMember,
	context: MatchingContext,
): Interval[] | null {
	switch (m.kind) {
		case "char":
			return context.ignoreCase
				? foldAsciiRange(m.value, m.value)
				: [{ from: m.value, to: m.value }];
		case "range":
			return context.ignoreCase
				? foldAsciiRange(m.from, m.to)
				: [{ from: m.from, to: m.to }];
		case "charset": {
			const intervals = setIntervals(m, context);
			if (intervals === null || !m.negated) return intervals;
			return complementIntervals(intervals);
		}
		case "string_member": {
			const intervals: Interval[] = [];
			for (const s of m.strings) {
				if (s.length !== 1) return null;
				const value = s[0];
				if (value === undefined) return null;
				const folded = context.ignoreCase
					? foldAsciiRange(value, value)
					: [{ from: value, to: value }];
				if (folded === null) return null;
				intervals.push(...folded);
			}
			return intervals;
		}
		case "set_op": {
			const left = memberIntervals(m.left, context);
			const right = memberIntervals(m.right, context);
			if (left === null || right === null) return null;
			return m.operator === "subtract"
				? subtractIntervals(left, right)
				: left.filter((x) => intervalsIntersect([x], right));
		}
		default:
			// A Unicode property escape cannot be expanded without the full UCD.
			return null;
	}
}

/** Union of a class's member intervals, before negation is applied. */
function unionIntervals(
	members: SetMember[],
	context: MatchingContext,
): Interval[] | null {
	const intervals: Interval[] = [];
	for (const member of members) {
		const memberRange = memberIntervals(member, context);
		if (memberRange === null) return null;
		intervals.push(...memberRange);
	}
	return intervals;
}

/**
 * Every code point a class can match, or null when that cannot be proven.
 * Sampling endpoints is not enough: a negated class can exclude both
 * endpoints while still containing an interior code point.
 */
function setIntervals(
	set: CharSetNode,
	context: MatchingContext,
): Interval[] | null {
	const intervals = unionIntervals(set.members, context);
	if (intervals === null) return null;
	const normalized = normalizeIntervals(intervals);
	return set.negated ? complementIntervals(normalized) : normalized;
}

/** Every code point a token can match, or null when it cannot be enumerated. */
function tokenIntervals(
	token: Token,
	context: MatchingContext,
): Interval[] | null {
	switch (token.kind) {
		case "char":
			return context.ignoreCase
				? foldAsciiRange(token.value, token.value)
				: [{ from: token.value, to: token.value }];
		case "charset":
			return setIntervals(token, context);
		default:
			return null;
	}
}

/**
 * Whether two tokens can match a common character. Null intervals resolve to
 * overlap, so two tokens in different `i` contexts compare by their own
 * matching sets and `(?i:a)` still overlaps `A`.
 */
function tokensOverlap(a: LocatedToken, b: LocatedToken): boolean {
	const left = tokenIntervals(a.token, a.context);
	const right = tokenIntervals(b.token, b.context);
	if (left === null || right === null) return true;
	return intervalsIntersect(left, right);
}

// ── Unambiguous nested repetition ─────────────────────────────────────────

function isUnambiguous(node: Token, context: MatchingContext): boolean {
	let branches: Token[][];
	if (node.kind === "group") {
		branches = node.branches;
		context = withModifiers(context, node.modifiers);
	} else {
		branches = [[node]];
	}

	for (const branch of branches) {
		if (branch.length === 0) return false;

		const first = branch[0]!;
		if (!isNonOptional(first)) return false;

		// Single-branch single-token: can't be unambiguous (classic nested rep).
		// Multi-branch single-token: within-branch check is N/A; rely on
		// cross-branch overlap check below.
		if (branch.length < 2) {
			if (branches.length === 1 || containsRepetition(first)) return false;
			continue;
		}

		const firstLeaves = getAllFirstLeaves(first, context);
		// An optional separator can disappear. A disjoint first character
		// alone therefore cannot establish a mandatory boundary.
		const second = branch[1]!;
		// A fixed single-character prefix still identifies every iteration
		// when its only optional suffix consumes a disjoint character.
		const fixedPrefix = first.kind === "char" || first.kind === "charset";
		if (
			!isNonOptional(second) &&
			!(
				branch.length === 2 &&
				fixedPrefix &&
				second.kind === "repetition" &&
				(second.child.kind === "char" || second.child.kind === "charset")
			)
		)
			return false;
		const seconds = getAllFirstLeaves(branch[1]!, context);
		if (!firstLeaves.length || !seconds.length) return false;
		for (const leaf of firstLeaves) {
			if (seconds.some((second) => tokensOverlap(leaf, second))) return false;
		}
	}

	if (branches.length > 1) {
		const allFirsts = branches.map((b) => getAllFirstLeaves(b[0]!, context));
		for (let i = 0; i < allFirsts.length; i++) {
			for (let j = i + 1; j < allFirsts.length; j++) {
				for (const ai of allFirsts[i]!) {
					for (const bj of allFirsts[j]!) {
						if (tokensOverlap(ai, bj)) return false;
					}
				}
			}
		}
	}

	return true;
}

// ── Alternation overlap detection ─────────────────────────────────────────

function getPrefixTokens(
	branch: Token[],
	context: MatchingContext,
): LocatedToken[] {
	const tokens: LocatedToken[] = [];
	for (const t of branch) {
		if (
			t.kind === "char" ||
			t.kind === "charset" ||
			t.kind === "unicode_property"
		) {
			tokens.push({ token: t, context });
			continue;
		}
		// Repetition with min >= 1 has a mandatory first character;
		// extract the first leaf of its child as the effective prefix token.
		if (t.kind === "repetition" && t.min >= 1) {
			const leaf = getFirstLeaf(t.child, context);
			if (leaf) {
				tokens.push(leaf);
				continue;
			}
		}
		break;
	}
	return tokens;
}

function hasAlternationReDoS(
	branches: Token[][],
	context: MatchingContext,
): boolean {
	if (branches.length < 2) return false;

	const prefixes = branches
		.map((b) => getPrefixTokens(b, context))
		.filter((p) => p.length > 0);

	if (prefixes.length < 2) return false;

	for (let i = 0; i < prefixes.length; i++) {
		for (let j = i + 1; j < prefixes.length; j++) {
			const a = prefixes[i]!;
			const b = prefixes[j]!;
			const shorter = a.length <= b.length ? a : b;
			const longer = a.length <= b.length ? b : a;

			let prefixMatch = true;
			for (let k = 0; k < shorter.length; k++) {
				if (!tokensOverlap(shorter[k]!, longer[k]!)) {
					prefixMatch = false;
					break;
				}
			}
			if (prefixMatch) return true;
		}
	}
	return false;
}

// ── Last-leaf extraction ─────────────────────────────────────────────────

/**
 * Returns the set of tokens that can appear at the end of a match for `node`.
 * Mirrors `getAllFirstLeaves` but for the trailing edge.
 */
function getAllLastLeaves(
	node: Token,
	context: MatchingContext,
): LocatedToken[] {
	if (
		node.kind === "char" ||
		node.kind === "charset" ||
		node.kind === "unicode_property"
	)
		return [{ token: node, context }];
	if (node.kind === "repetition") return getAllLastLeaves(node.child, context);
	if (node.kind === "group") {
		const leaves: LocatedToken[] = [];
		const childContext = withModifiers(context, node.modifiers);
		for (const branch of node.branches) {
			if (branch.length > 0) {
				leaves.push(
					...getAllLastLeaves(branch[branch.length - 1]!, childContext),
				);
			}
		}
		return leaves;
	}
	return [];
}

// ── Sequential overlap detection ──────────────────────────────────────────

/** Returns true when `node` is or contains a repetition (quantifier). */
function containsRepetition(node: Token): boolean {
	if (node.kind === "repetition")
		return (
			node.min !== node.max || (node.max > 0 && containsRepetition(node.child))
		);
	if (node.kind === "group") {
		for (const branch of node.branches) {
			for (const child of branch) {
				if (containsRepetition(child)) return true;
			}
		}
	}
	return false;
}

/**
 * Checks whether the trailing match domain of token `a` overlaps with the
 * leading match domain of token `b`. Only flagged when `a` is or contains a
 * quantifier; a literal followed by a quantifier does not create the same
 * over-consume risk because the literal cannot expand.
 */
function hasDangerAdjacency(
	a: Token,
	b: Token,
	context: MatchingContext,
): boolean {
	if (!containsRepetition(a)) return false;
	const lastLeaves = getAllLastLeaves(a, context);
	const firstLeaves = getAllFirstLeaves(b, context);
	if (lastLeaves.length === 0 || firstLeaves.length === 0) return false;
	for (const la of lastLeaves) {
		for (const fb of firstLeaves) {
			if (tokensOverlap(la, fb)) return true;
		}
	}
	return false;
}

// ── Anchoring and suffix detection ────────────────────────────────────────

function detectAnchored(root: Node): boolean {
	if (root.kind !== "root") return false;
	const branches = root.branches;
	if (branches.length !== 1) return false;
	const stack = branches[0]!;
	if (stack.length < 2) return false;
	const first = stack[0]!;
	const last = stack[stack.length - 1]!;
	return (
		first.kind === "position" &&
		first.value === "^" &&
		last.kind === "position" &&
		last.value === "$"
	);
}

/** Returns the trailing char/charset token of a single-branch root, or null. */
function getSuffixToken(root: Node): Token | null {
	if (root.kind !== "root") return null;
	const branches = root.branches;
	if (branches.length !== 1) return null;
	const stack = branches[0]!;
	for (let i = stack.length - 1; i >= 0; i--) {
		const child = stack[i]!;
		if (child.kind === "position") continue;
		if (child.kind === "char" || child.kind === "charset") return child;
		break;
	}
	return null;
}

/**
 * Checks whether any repetition in the AST has a child whose character set
 * overlaps with `suffix`. If so, the suffix does NOT mitigate backtracking
 * because preceding quantifiers can consume the suffix character, forcing
 * the engine to backtrack through them before reaching it.
 */
function suffixIsExclusive(
	node: Token | Node,
	suffix: LocatedToken,
	context: MatchingContext,
): boolean {
	if (node.kind === "repetition") {
		// Use getAllLastLeaves to extract actual character-matching tokens
		// from the repetition's child (which may be a group, another
		// repetition, or a leaf token). tokensOverlap alone fails on groups.
		const lastLeaves = getAllLastLeaves(node.child, context);
		for (const leaf of lastLeaves) {
			if (tokensOverlap(leaf, suffix)) return false;
		}
		return suffixIsExclusive(node.child, suffix, context);
	}
	if (node.kind === "root" || node.kind === "group") {
		const childContext =
			node.kind === "group" ? withModifiers(context, node.modifiers) : context;
		for (const branch of node.branches) {
			for (const child of branch) {
				if (!suffixIsExclusive(child, suffix, childContext)) return false;
			}
		}
	}
	return true;
}

function detectStaticSuffix(root: Node, context: MatchingContext): boolean {
	const suffix = getSuffixToken(root);
	if (!suffix) return false;
	return suffixIsExclusive(root, { token: suffix, context }, context);
}

// ── AST walking ───────────────────────────────────────────────────────────

// ── Public API ────────────────────────────────────────────────────────────

const POSITION_VALUES: ReadonlySet<string> = new Set(["^", "$", "b", "B"]);

/** A pending node to validate, with the path that names it in the message. */
type VerifyFrame = { value: unknown; path: string; leave?: object };

function nodeShapeError(path: string, expected: string): never {
	throw new TypeError(
		`analyze() expects an AST node: ${path} must be ${expected}`,
	);
}

function requireBoolean(
	node: Record<string, unknown>,
	key: string,
	path: string,
) {
	if (typeof node[key] !== "boolean") {
		nodeShapeError(`${path}.${key}`, "a boolean");
	}
}

function requireString(
	node: Record<string, unknown>,
	key: string,
	path: string,
) {
	if (typeof node[key] !== "string") {
		nodeShapeError(`${path}.${key}`, "a string");
	}
}

function requireCodePoint(
	node: Record<string, unknown>,
	key: string,
	path: string,
) {
	const value = node[key];
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 0 ||
		value > MAX_CODE_POINT
	) {
		nodeShapeError(`${path}.${key}`, "a code point between 0 and 0x10FFFF");
	}
}

function requireNodeList(value: unknown, path: string): VerifyFrame[] {
	if (!Array.isArray(value)) nodeShapeError(path, "an array of token arrays");
	const frames: VerifyFrame[] = [];
	for (const [index, branch] of value.entries()) {
		if (!Array.isArray(branch)) {
			nodeShapeError(`${path}[${index}]`, "an array of tokens");
		}
		for (const [tokenIndex, token] of branch.entries()) {
			frames.push({ value: token, path: `${path}[${index}][${tokenIndex}]` });
		}
	}
	return frames;
}

function requireMembers(value: unknown, path: string): VerifyFrame[] {
	if (!Array.isArray(value)) nodeShapeError(path, "an array of set members");
	return value.map((member, index) => ({
		value: member,
		path: `${path}[${index}]`,
	}));
}

/**
 * Validates a set member and returns the frames for its children.
 * Members are checked here rather than by `kind` alone because a member is a
 * distinct union from a token.
 */
function verifyMember(
	member: Record<string, unknown>,
	path: string,
): VerifyFrame[] {
	switch (member.kind) {
		case "char":
			requireCodePoint(member, "value", path);
			return [];
		case "range":
			requireCodePoint(member, "from", path);
			requireCodePoint(member, "to", path);
			return [];
		case "charset":
			requireBoolean(member, "negated", path);
			return requireMembers(member.members, `${path}.members`);
		case "unicode_property":
			requireString(member, "property", path);
			requireBoolean(member, "negated", path);
			return [];
		case "string_member": {
			requireBoolean(member, "negated", path);
			const strings = member.strings;
			if (!Array.isArray(strings)) {
				nodeShapeError(`${path}.strings`, "an array of code point arrays");
			}
			for (const [index, codePoints] of strings.entries()) {
				if (!Array.isArray(codePoints)) {
					nodeShapeError(
						`${path}.strings[${index}]`,
						"an array of code points",
					);
				}
				for (const codePoint of codePoints) {
					if (
						typeof codePoint !== "number" ||
						!Number.isInteger(codePoint) ||
						codePoint < 0 ||
						codePoint > MAX_CODE_POINT
					) {
						nodeShapeError(
							`${path}.strings[${index}]`,
							"code points between 0 and 0x10FFFF",
						);
					}
				}
			}
			return [];
		}
		case "set_op":
			if (member.operator !== "subtract" && member.operator !== "intersect") {
				nodeShapeError(`${path}.operator`, '"subtract" or "intersect"');
			}
			return [
				{ value: member.left, path: `${path}.left` },
				{ value: member.right, path: `${path}.right` },
			];
		default:
			return nodeShapeError(
				`${path}.kind`,
				"char, range, charset, unicode_property, string_member, or set_op",
			);
	}
}

/**
 * Rejects a value whose shape is not an AST node.
 *
 * The analyzer reads each node's fields directly, so a value that carries only
 * a `kind` string would either walk to nothing and be reported safe or throw
 * an internal error. Both outcomes break the documented fail-closed contract,
 * so the whole tree is verified before analysis. The traversal uses an
 * explicit stack so a deeply nested tree cannot overflow the analyzer stack
 * before the analyzer's own depth guard runs.
 */
function assertNode(value: unknown): asserts value is Node {
	const tokens: VerifyFrame[] = [{ value, path: "ast" }];
	const members: VerifyFrame[] = [];
	// Track only ancestors so callers can reuse the same preset in sibling branches.
	const active = new Set<object>();
	function enter(stack: VerifyFrame[], node: object, path: string) {
		if (active.has(node)) nodeShapeError(path, "an acyclic AST");
		active.add(node);
		stack.push({ value: node, path, leave: node });
	}

	while (tokens.length > 0 || members.length > 0) {
		const memberFrame = members.pop();
		if (memberFrame) {
			if (memberFrame.leave) {
				active.delete(memberFrame.leave);
				continue;
			}
			const member = memberFrame.value;
			if (
				typeof member !== "object" ||
				member === null ||
				Array.isArray(member)
			) {
				nodeShapeError(memberFrame.path, "a set member object");
			}
			enter(members, member, memberFrame.path);
			members.push(
				...verifyMember(member as Record<string, unknown>, memberFrame.path),
			);
			continue;
		}

		const frame = tokens.pop()!;
		if (frame.leave) {
			active.delete(frame.leave);
			continue;
		}
		const node = frame.value;
		if (typeof node !== "object" || node === null || Array.isArray(node)) {
			nodeShapeError(frame.path, "an AST node object");
		}
		enter(tokens, node, frame.path);
		const record = node as Record<string, unknown>;
		const kind = record.kind;

		switch (kind) {
			case "root":
				if (frame.path !== "ast")
					nodeShapeError(frame.path, "only the outermost kind to be root");

				tokens.push(
					...requireNodeList(record.branches, `${frame.path}.branches`),
				);
				break;
			case "group":
				requireBoolean(record, "capturing", frame.path);
				tokens.push(
					...requireNodeList(record.branches, `${frame.path}.branches`),
				);
				break;
			case "repetition": {
				for (const key of ["min", "max"] as const) {
					const count = record[key];
					if (typeof count !== "number" || Number.isNaN(count) || count < 0) {
						nodeShapeError(`${frame.path}.${key}`, "a non-negative number");
					}
				}
				requireBoolean(record, "greedy", frame.path);
				tokens.push({ value: record.child, path: `${frame.path}.child` });
				break;
			}
			case "char":
				requireCodePoint(record, "value", frame.path);
				break;
			case "charset":
				requireBoolean(record, "negated", frame.path);
				members.push(
					...requireMembers(record.members, `${frame.path}.members`),
				);
				break;
			case "position":
				if (
					typeof record.value !== "string" ||
					!POSITION_VALUES.has(record.value)
				) {
					nodeShapeError(`${frame.path}.value`, 'one of "^", "$", "b", "B"');
				}
				break;
			case "backreference": {
				const index = record.index;
				if (
					typeof index !== "number" ||
					!Number.isInteger(index) ||
					index < 1
				) {
					nodeShapeError(`${frame.path}.index`, "a positive integer");
				}
				break;
			}
			case "unicode_property":
				requireString(record, "property", frame.path);
				requireBoolean(record, "negated", frame.path);
				break;
			default:
				nodeShapeError(
					`${frame.path}.kind`,
					"a known node kind (root, group, repetition, char, charset, position, backreference, or unicode_property)",
				);
		}
	}
}

/**
 * Resolves `AnalyzeOptions.limit`, rejecting values that would silently
 * disable the repetition check: `NaN` and any non-number make every
 * comparison false, and a negative number flags every pattern. An omitted
 * limit uses the default; a supplied limit must be a non-negative number.
 * `Infinity` explicitly opts out of the check.
 */
export function resolveRepetitionLimit(limit: number | undefined): number {
	if (limit === undefined) return DEFAULT_REPETITION_LIMIT;
	if (typeof limit !== "number" || Number.isNaN(limit) || limit < 0) {
		const received =
			limit !== null && typeof limit === "object" ? "object" : String(limit);
		throw new TypeError(
			`limit must be a non-negative number of repetitions (received ${received})`,
		);
	}
	return limit;
}

export function analyze(ast: Node, opts: AnalyzeOptions = {}): AnalysisResult {
	assertNode(ast);
	const limit = resolveRepetitionLimit(opts.limit);
	const context: MatchingContext = {
		ignoreCase: opts.ignoreCase === true,
		mode: "",
	};

	let repCount = 0,
		starHeight = 0;
	const findings: Finding[] = [];
	const seen = new WeakSet<Node>();
	function record(
		code: FindingCode,
		message: string,
		severity: Finding["severity"],
		first: Node,
		last: Node = first,
	) {
		const a = spans.get(first),
			b = spans.get(last);
		const located = a && b && a.source === b.source;
		findings.push({
			code,
			message,
			severity,
			start: located ? a.start : null,
			end: located ? b.end : null,
			fragment: located ? a.source.slice(a.start, b.end) : null,
		});
	}

	type Repeated = Extract<Token, { kind: "repetition" }>;
	function visit(
		node: Node,
		ctx: MatchingContext,
		depth: number,
		repeated?: Repeated,
		ambiguous?: Repeated,
	) {
		if (node.kind === "repetition") {
			repCount++;
			starHeight = Math.max(starHeight, depth + 1);
			if (node.max === 0) return;
			if (ambiguous && node.min !== node.max && !seen.has(ambiguous)) {
				seen.add(ambiguous);
				record(
					"nested-repetition",
					`Nested repetition detected (star height ${depth + 1}): variable lengths can split the same input across iterations.`,
					depth >= 2 ? "critical" : "high",
					ambiguous,
				);
			}
			// A wrapper that runs at most once cannot amplify its child.
			const loops = node.max > 1;
			visit(
				node.child,
				ctx,
				depth + 1,
				loops ? node : repeated,
				loops && !isUnambiguous(node.child, ctx) ? node : ambiguous,
			);
			return;
		}
		if (node.kind !== "root" && node.kind !== "group") return;
		const inner =
			node.kind === "group" ? withModifiers(ctx, node.modifiers) : ctx;
		if (repeated && hasAlternationReDoS(node.branches, inner)) {
			record(
				"overlapping-alternatives",
				"Alternatives with overlapping prefixes inside a quantifier can consume the same input.",
				"high",
				repeated,
			);
		}
		for (const branch of node.branches) {
			let first = -1,
				last = -1;
			for (let i = 0; i < branch.length; i++) {
				const child = branch[i]!;
				visit(child, inner, depth, repeated, ambiguous);
				if (
					i + 1 < branch.length &&
					hasDangerAdjacency(child, branch[i + 1]!, inner)
				) {
					if (first === -1) first = i;
					last = i;
				}
			}
			if (first >= 0 && (repeated || last > first)) {
				record(
					"sequential-overlap",
					"Sequential overlapping quantifiers: a repetition can consume text needed by the following token.",
					"high",
					branch[first]!,
					branch[last + 1]!,
				);
			}
		}
	}
	visit(ast, context, 0);
	if (repCount > limit)
		record(
			"repetition-limit",
			`Exceeded repetition limit: ${repCount} > ${limit}`,
			repCount > 2 * limit ? "high" : "low",
			ast,
		);
	const severity: Finding["severity"] = findings.some(
		(f) => f.severity === "critical",
	)
		? "critical"
		: findings.some((f) => f.severity === "high")
			? "high"
			: "low";
	const details = {
		findings,
		semanticChange: false,
		reasons: findings.map((f) => f.message),
		starHeight,
		repCount,
		hasAlternationReDoS: findings.some(
			(f) => f.code === "overlapping-alternatives",
		),
		hasSequentialOverlap: findings.some((f) => f.code === "sequential-overlap"),
		anchored: detectAnchored(ast),
		hasStaticSuffix: detectStaticSuffix(ast, context),
		error: null,
		fix: null,
	};
	return findings.length
		? { ...details, status: "unsafe", safe: false, severity }
		: { ...details, status: "safe", safe: true, severity: "none" };
}
