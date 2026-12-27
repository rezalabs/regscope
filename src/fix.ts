import { analyze, resolveRepetitionLimit } from "./analyze.js";
import type { Node, RootNode, Token } from "./ast.js";
import { generate } from "./generator.js";
import { spans, tokenize } from "./parser.js";

// ── Types ─────────────────────────────────────────────────────────────────

export type FixResult = {
	safe: boolean;
	fixed: string | null;
	original: string;
	semanticChange: boolean;
};

export type FixOptions = {
	limit?: number;
	/**
	 * RegExp flags for a string pattern and for the verification re-parse.
	 * `u` and `v` select the syntax mode; pass them when the input node was
	 * parsed in a unicode-aware mode so the fixed pattern is re-parsed the same way.
	 */
	flags?: string;
};

// Only change top-level greedy runs. Splice the original source so syntax
// elsewhere (including escapes, group names and captures) stays untouched.
function replacement(node: Token, terminal: boolean): string | null {
	if (
		node.kind !== "repetition" ||
		!node.greedy ||
		node.min !== 1 ||
		node.max !== Infinity
	)
		return null;
	const group = node.child;
	if (
		group.kind !== "group" ||
		group.modifiers ||
		group.lookahead ||
		group.negatedLookahead ||
		group.lookbehind ||
		group.negatedLookbehind
	)
		return null;
	const branch = group.branches[0];
	const first = branch?.[0];
	if (!first || !branch) return null;
	// A terminal greedy plus consumes the entire run in its first iteration.
	// A following expression could force backtracking and change the capture.
	if (
		group.branches.length === 1 &&
		branch.length === 1 &&
		first.kind === "repetition" &&
		first.min === 1 &&
		first.max === Infinity &&
		first.greedy &&
		(first.child.kind === "char" || first.child.kind === "charset") &&
		(!group.capturing || terminal)
	) {
		const loc = spans.get(group)!;
		return loc.source.slice(loc.start, loc.end);
	}
	// The one-character alternative must come first, preserving match order.
	if (
		!group.capturing &&
		group.branches.length > 1 &&
		branch.length === 1 &&
		first.kind === "char" &&
		group.branches.every(
			(b) =>
				b.length > 0 &&
				b.every((t) => t.kind === "char" && t.value === first.value),
		)
	) {
		const loc = spans.get(first)!;
		return `${loc.source.slice(loc.start, loc.end)}+`;
	}
	return null;
}

export function suggest(
	ast: RootNode,
	source: string,
	flags: string,
	limit: number | undefined,
): string | null {
	let out = "",
		cursor = 0;
	for (const branch of ast.branches) {
		for (const [i, node] of branch.entries()) {
			const next = branch[i + 1];
			const terminal =
				!next ||
				(i === branch.length - 2 &&
					next.kind === "position" &&
					next.value === "$");
			// Unicode string-valued sets can consume different lengths.
			if (
				flags.includes("v") &&
				node.kind === "repetition" &&
				node.child.kind === "group"
			) {
				const inner = node.child.branches[0]?.[0];
				if (
					inner?.kind === "repetition" &&
					inner.child.kind === "charset" &&
					inner.child.members.some(
						(m) => m.kind !== "char" && m.kind !== "range",
					)
				)
					continue;
			}
			const text = replacement(node, terminal);
			const loc = spans.get(node);
			if (text === null || !loc) continue;
			// A new leading digit could extend a preceding backreference.
			if (/^[0-9]/.test(text)) continue;
			out += source.slice(cursor, loc.start) + text;
			cursor = loc.end;
		}
	}
	if (!cursor) return null;
	out += source.slice(cursor);
	try {
		return analyze(tokenize(out, flags), {
			limit,
			ignoreCase: flags.includes("i"),
		}).safe
			? out
			: null;
	} catch {
		return null;
	}
}

// ── Public API ────────────────────────────────────────────────────────────

/**
 * The result of a fix that could not be produced. Every failure path returns
 * the same fail-closed shape, so a caller never has to distinguish an invalid
 * pattern from an unrepresentable AST.
 */
function unfixed(original: string): FixResult {
	return { safe: false, fixed: null, original, semanticChange: false };
}

export function fixRegex(
	pattern: string | Node,
	opts: FixOptions = {},
): FixResult {
	const limit = resolveRepetitionLimit(opts.limit);
	const flags = opts.flags ?? "";

	let source = typeof pattern === "string" ? pattern : "";

	try {
		if (typeof pattern !== "string") {
			analyze(pattern, { limit });
			source = generate(pattern);
		}
		const ast = tokenize(source, flags);
		const analysis = analyze(ast, { limit, ignoreCase: flags.includes("i") });
		const fixed = analysis.safe ? null : suggest(ast, source, flags, limit);
		return {
			safe: analysis.safe || fixed !== null,
			fixed,
			original: source,
			semanticChange: false,
		};
	} catch {
		return unfixed(source);
	}
}
