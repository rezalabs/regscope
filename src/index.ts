// ── Public API ────────────────────────────────────────────────────────────
//
// regscope: Parse, reconstruct, and analyze regex patterns for ReDoS.
//
// Usage:
//   import { parse, generate, inspect, fix } from 'regscope';
//
//   const ast = parse('(a+)+y');
//   const result = inspect('(a+)+y');
//   const fixed = fix('(a+)+');
//   const str = generate(ast);

// ── Core exports ─────────────────────────────────────────────────────────

export { analyze } from "./analyze.js";

export { generate } from "./generator.js";
export { tokenize as parse } from "./parser.js";

// ── Preset exports ───────────────────────────────────────────────────────

export {
	digits,
	dot,
	lineTerminators,
	negate,
	whitespace,
	wordChars,
} from "./preset.js";

// ── Type exports ─────────────────────────────────────────────────────────

export type {
	AnalysisError,
	AnalysisResult,
	AnalyzeOptions,
	Finding,
	FindingCode,
	Severity,
} from "./analyze.js";
export type {
	BackreferenceNode,
	CharMember,
	CharNode,
	CharSetNode,
	GroupNode,
	Node,
	PositionNode,
	RangeMember,
	RepetitionNode,
	RootNode,
	SetMember,
	SetOpNode,
	StringMemberNode,
	Token,
	UnicodePropertyNode,
} from "./ast.js";

export type {
	FixOptions,
	FixResult,
} from "./fix.js";

// ── Convenience API ──────────────────────────────────────────────────────

import type {
	AnalysisError,
	AnalysisResult,
	AnalyzeOptions,
} from "./analyze.js";
import { analyze, resolveRepetitionLimit } from "./analyze.js";
import type { FixOptions, FixResult } from "./fix.js";
import { fixRegex as fixImpl, suggest } from "./fix.js";
import { modeFromFlags, tokenize } from "./parser.js";

/** Options for `inspect()`: the analysis options plus the pattern's flags. */
export type InspectOptions = AnalyzeOptions & {
	/** RegExp flags for a string pattern; `u` and `v` select the syntax mode. */
	flags?: string;
};

/**
 * Coerces any input to a pattern source plus its flags: a RegExp contributes
 * both `.source` and `.flags`; anything else is coerced to a string and uses
 * the caller-supplied flags. RegExp detection is cross-realm-safe via
 * `Object.prototype.toString`, which fails with `instanceof` across iframes
 * and `vm` contexts.
 */
function coercePattern(
	input: unknown,
	flags?: string,
): { source: string; flags: string } {
	if (
		input !== null &&
		input !== undefined &&
		Object.prototype.toString.call(input) === "[object RegExp]"
	) {
		const re = input as RegExp;
		return { source: re.source, flags: re.flags };
	}
	if (typeof input === "string") return { source: input, flags: flags ?? "" };
	return { source: String(input), flags: flags ?? "" };
}

/**
 * Classifies a caught error into a human-readable reason string.
 *
 * Parse errors (SyntaxError, including the parser's ParseError subclass)
 * describe invalid input. RangeError indicates the analysis exceeded the
 * recursion limit on a syntactically valid but pathologically deep pattern.
 * Anything else is an unexpected internal failure. Each gets a distinct,
 * honest message so callers are never told their syntax is invalid when it
 * is not.
 */
function describeFailure(
	err: unknown,
	stage: "input" | "options" | "parse" | "analysis",
): AnalysisError {
	try {
		const detail = err instanceof Error ? err.message : String(err);
		if (stage === "options")
			return { code: "invalid-options", message: `Analysis failed: ${detail}` };
		if (stage !== "input" && err instanceof RangeError)
			return {
				code: "too-complex",
				message: `Pattern too complex to analyze reliably: ${detail}`,
			};
		if (stage === "parse" && err instanceof SyntaxError)
			return {
				code: "invalid-syntax",
				message: `Invalid regex syntax: ${detail}`,
			};
		return { code: "analysis-failed", message: `Analysis failed: ${detail}` };
	} catch {
		return {
			code: "analysis-failed",
			message: "Analysis failed: the thrown value could not be described",
		};
	}
}

/**
 * Parses a regex pattern and returns a full ReDoS analysis including
 * severity level, reasons, and a suggested fix if unsafe.
 *
 * Accepts strings, RegExp objects, or any value coercible to string. A RegExp
 * contributes both its source and its flags, so `u`/`v` patterns parse in the
 * syntax mode they were written for; pass `flags` to describe a string.
 *
 * Never throws: invalid syntax, patterns too complex to analyze, and
 * unexpected errors all produce a structured result. The result is
 * fail-closed with status "error" and no risk rating.
 */
export function inspect(
	pattern: string | RegExp | unknown,
	opts?: InspectOptions,
): AnalysisResult {
	let stage: "input" | "options" | "parse" | "analysis" = "input";
	try {
		const { source, flags } = coercePattern(pattern, opts?.flags);
		stage = "options";
		modeFromFlags(flags);
		const limit = resolveRepetitionLimit(opts?.limit);
		const effectiveFlags =
			typeof pattern === "string" && opts?.ignoreCase && !flags.includes("i")
				? `${flags}i`
				: flags;
		stage = "parse";
		const ast = tokenize(source, effectiveFlags);
		stage = "analysis";
		const options: AnalyzeOptions = {
			limit,
			ignoreCase: effectiveFlags.includes("i"),
		};
		const result = analyze(ast, options);

		if (result.status === "unsafe") {
			result.fix = suggest(ast, source, effectiveFlags, options.limit);
		}
		return result;
	} catch (err) {
		const error = describeFailure(err, stage);
		return {
			status: "error",
			error,
			findings: [],
			semanticChange: false,
			safe: false,
			severity: "none",
			reasons: [error.message],
			starHeight: 0,
			repCount: 0,
			hasAlternationReDoS: false,
			hasSequentialOverlap: false,
			anchored: false,
			hasStaticSuffix: false,
			fix: null,
		};
	}
}

/**
 * Attempts to automatically fix a ReDoS-vulnerable regex pattern.
 *
 * Accepts strings, AST nodes, RegExp objects and coercible input. A RegExp
 * contributes its flags as well as its source; pass `flags` for a string.
 *
 * Never throws, mirroring inspect(): a pattern too complex to fix (or any
 * unexpected failure) yields a fail-closed result with no fix. Call inspect()
 * to obtain the diagnostic reasons when fixed is null.
 */
export function fix(
	pattern: string | RegExp | unknown,
	opts?: FixOptions,
): FixResult {
	let source = "";
	try {
		if (pattern && typeof pattern === "object" && "kind" in pattern)
			return fixImpl(pattern as import("./ast.js").Node, opts);
		const coerced = coercePattern(pattern, opts?.flags);
		source = coerced.source;
		return fixImpl(coerced.source, { ...opts, flags: coerced.flags });
	} catch {
		// Coercion runs inside the try so a throwing toString() cannot escape
		// the never-throws contract documented above; `original` stays
		// best-effort (empty when coercion itself failed).
		return {
			safe: false,
			fixed: null,
			original: source,
			semanticChange: false,
		};
	}
}
