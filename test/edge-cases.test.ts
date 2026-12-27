// ── Boundary and Representation Edge Cases ────────────────────────────────
// Regression tests for defects found at input, output, state, and
// representation boundaries. Each test states the contract it protects.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyze } from "../src/analyze.ts";
import type { CharSetNode, RepetitionNode, RootNode } from "../src/ast.ts";
import { generate } from "../src/generator.ts";
import { inspect } from "../src/index.ts";
import { tokenize } from "../src/parser.ts";
import { digits } from "../src/preset.ts";

/** Match signature of `re` across `probes`, capturing index and match text. */
function matchSignature(re: RegExp, probes: string[]): string[] {
	return probes.map((probe) => {
		const match = re.exec(probe);
		return match ? `${match.index}:${match[0]}` : "null";
	});
}

/** generate() output must reparse to the identical AST. */
function assertReparseStable(pattern: string, flags = ""): string {
	const ast = tokenize(pattern, flags);
	const out = generate(ast);
	assert.deepEqual(
		tokenize(out, flags),
		ast,
		`generate(${JSON.stringify(pattern)}) = ${JSON.stringify(out)} must reparse identically`,
	);
	return out;
}

/** generate() output must match the same strings as the source pattern. */
function assertEquivalent(
	pattern: string,
	probes: string[],
	flags = "",
): string {
	const out = generate(tokenize(pattern, flags));
	assert.deepEqual(
		matchSignature(new RegExp(out, flags), probes),
		matchSignature(new RegExp(pattern, flags), probes),
		`generate(${JSON.stringify(pattern)}) = ${JSON.stringify(out)} must be equivalent`,
	);
	return out;
}

// ── Parser: escape resolution must not change class grammar ──────────────

describe("Parser; escaped characters keep their class role", () => {
	it("keeps a resolved hyphen literal instead of creating a range", () => {
		// /[a\u002Dz]/ matches a, -, z (not b).
		const ast = tokenize(String.raw`[a\u002Dz]`);
		const set = ast.branches[0]![0] as CharSetNode;
		assert.deepEqual(set.members, [
			{ kind: "char", value: 97 },
			{ kind: "char", value: 45 },
			{ kind: "char", value: 122 },
		]);
		assertEquivalent(String.raw`[a\u002Dz]`, ["a", "-", "b", "z"]);
	});

	it("parses a range that starts with a resolved hyphen", () => {
		// /[\u002D-a]/ is the range 0x2D-0x61, so it matches "-" through "a".
		const ast = tokenize(String.raw`[\u002D-a]`);
		const set = ast.branches[0]![0] as CharSetNode;
		assert.deepEqual(set.members, [{ kind: "range", from: 45, to: 97 }]);
		assertEquivalent(String.raw`[\u002D-a]`, ["-", "0", "a", "b"]);
	});

	it("keeps a resolved ampersand literal instead of creating a set operator", () => {
		const ast = tokenize(String.raw`[\u0026&]`);
		const set = ast.branches[0]![0] as CharSetNode;
		assert.deepEqual(set.members, [
			{ kind: "char", value: 38 },
			{ kind: "char", value: 38 },
		]);
	});
});

// ── Parser: pending range dash before a multi-character set ──────────────

describe("Parser; range dash before a class escape", () => {
	it("keeps the literal hyphen when the endpoint is a class escape", () => {
		// /[a-\d]/ (non-unicode) matches a, -, and every digit; it is not a range.
		const ast = tokenize(String.raw`[a-\d]`);
		const set = ast.branches[0]![0] as CharSetNode;
		assert.deepEqual(set.members, [
			{ kind: "char", value: 97 },
			{ kind: "char", value: 45 },
			digits(),
		]);
		assertEquivalent(String.raw`[a-\d]`, ["a", "-", "0", "/", "z"]);
		assertReparseStable(String.raw`[a-\d]`);
	});

	it("keeps the hyphen in negated and word/space variants", () => {
		for (const pattern of [
			String.raw`[^a-\d]`,
			String.raw`[a-\w]`,
			String.raw`[a-\s]`,
			String.raw`[a-\D]`,
			String.raw`[a-\W]`,
			String.raw`[a-\S]`,
		]) {
			const out = assertReparseStable(pattern);
			assert.equal(
				new RegExp(out).test("-"),
				new RegExp(pattern).test("-"),
				`${pattern} must keep matching "-"`,
			);
		}
	});
});

// ── Parser: named backreferences after an octal fallback splice ──────────

describe("Parser; named backreference positions", () => {
	it("resolves the named reference after an earlier octal fallback", () => {
		// \18 with two groups falls back to octal char 1 followed by "8";
		// \k<x> must still point at group 1. Splicing the fallback in front
		// of it must not shift its recorded position.
		const ast = tokenize(String.raw`(?<x>a)(a)\18\k<x>`) as RootNode;
		const tokens = ast.branches[0]!;
		assert.equal(tokens.length, 5);
		assert.deepEqual(tokens[2], { kind: "char", value: 1 });
		assert.deepEqual(tokens[3], { kind: "char", value: 56 });
		assert.deepEqual(tokens[4], { kind: "backreference", index: 1 });
		assertEquivalent(String.raw`(?<x>a)(a)\18\k<x>`, ["aa\u00018a", "aa8a"]);
	});

	it("resolves every named reference to a real group index", () => {
		for (const pattern of [
			String.raw`(?<x>a)(a)\118\k<x>`,
			String.raw`(?<x>a)(a)\18\k<x>\10`,
			String.raw`(?<x>a)\k<x>\18`,
		]) {
			const walk = (node: RootNode): void => {
				for (const branch of node.branches) {
					for (const token of branch) {
						if (token.kind === "backreference") {
							assert.ok(token.index >= 1, `${pattern}: \\0 is not a reference`);
						}
						if (token.kind === "group") {
							walk({ kind: "root", branches: token.branches });
						}
					}
				}
			};
			walk(tokenize(pattern) as RootNode);
		}
	});
});

// ── Parser: quantifier counts beyond the safe integer range ──────────────

describe("Parser; quantifier counts at the safe integer boundary", () => {
	it("clamps a huge count instead of saturating to Infinity", () => {
		const huge = "9".repeat(400);
		const ast = tokenize(`a{${huge}}`);
		const rep = ast.branches[0]![0] as RepetitionNode;
		assert.equal(rep.min, Number.MAX_SAFE_INTEGER);
		assert.equal(rep.max, Number.MAX_SAFE_INTEGER);

		const out = generate(ast);
		assert.equal(out, `a{${Number.MAX_SAFE_INTEGER}}`);
		assert.doesNotThrow(() => new RegExp(out));
	});

	it("clamps counts that would otherwise render in exponential notation", () => {
		// String(1e21) is "1e+21", which is not valid quantifier syntax.
		const ast = tokenize(`a{${"9".repeat(22)}}`);
		const out = generate(ast);
		assert.match(out, /^a\{\d+\}$/);
		assert.doesNotThrow(() => new RegExp(out));
	});

	it("keeps Infinity reserved for the open-ended maximum", () => {
		const rep = tokenize(`a{0,${"9".repeat(400)}}`)
			.branches[0]![0] as RepetitionNode;
		assert.equal(rep.min, 0);
		assert.equal(rep.max, Number.MAX_SAFE_INTEGER);
		const open = tokenize("a{0,}").branches[0]![0] as RepetitionNode;
		assert.equal(open.max, Infinity);
	});
});

// ── Generator: nested character sets ────────────────────────────────────

describe("Generator; nested character sets", () => {
	it("renders a nested negated set as a shorthand, not as class negation", () => {
		// [\Dz] is non-digits plus z. Rendering it as [^0-9z] would negate
		// the whole class and drop z from the result.
		const out = assertEquivalent(String.raw`[\Dz]`, ["a", "z", "0", "-"]);
		assert.equal(out, String.raw`[\Dz]`);
		assertReparseStable(String.raw`[\Dz]`);

		for (const pattern of [
			String.raw`[^\W]`,
			String.raw`[\W\d]`,
			String.raw`[^a\D]`,
			String.raw`[\S\s]`,
		]) {
			assertReparseStable(pattern);
		}
	});

	it("renders nested positive shorthands as escapes", () => {
		assert.equal(generate(tokenize(String.raw`[\d]`)), String.raw`[\d]`);
		assert.equal(generate(tokenize(String.raw`[\w]`)), String.raw`[\w]`);
		assert.equal(generate(tokenize(String.raw`[\s]`)), String.raw`[\s]`);
	});

	it("escapes a literal bracket inside a set operand", () => {
		// A v-mode subtraction of a literal open bracket from "a" is valid.
		// Emitting a bare "[" starts a nested class and makes the output invalid.
		const out = assertReparseStable(String.raw`[a--\[]`, "v");
		assert.doesNotThrow(() => new RegExp(out, "v"));
		assert.equal(new RegExp(out, "v").test("a"), true);
		assert.equal(new RegExp(out, "v").test("["), false);
	});

	it("escapes literal ampersands that would form a set operator", () => {
		// [\&&] is a class containing "&"; emitting two bare "&" characters
		// turns them into the && intersection operator.
		const out = assertReparseStable(String.raw`[\&&]`, "v");
		assert.deepEqual(tokenize(out, "v"), tokenize(String.raw`[\&&]`, "v"));
	});

	it("keeps an empty \\q{} string member", () => {
		// ^a[\q{}]b$ (v-mode) matches "ab" because \q{} matches the empty
		// string. Emitting an empty class body drops the member entirely.
		const ast = tokenize(String.raw`^a[\q{}]b$`, "v");
		const out = generate(ast);
		assert.equal(out, String.raw`^a[\q{}]b$`);
		assert.deepEqual(tokenize(out, "v"), ast);
		const re = new RegExp(out, "v");
		assert.equal(re.test("ab"), true);
		assert.equal(re.test("aqb"), false);
	});
});

// ── Analyzer: proving disjointness vs sampling ──────────────────────────

describe("Analyze; negated set coverage", () => {
	it("flags overlap between a range and a set excluding its interior", () => {
		// [a-c] and [^ac] both match "b"; the two alternatives make the
		// group exponentially ambiguous. Checking only range endpoints
		// concludes (wrongly) that they are disjoint.
		const result = inspect("([a-c]|[^ac])+!");
		assert.equal(result.safe, false);
		assert.equal(result.hasAlternationReDoS, true);
	});

	it("flags the multi-letter variant", () => {
		const result = inspect("([a-z]|[^amz])+!");
		assert.equal(result.safe, false);
		assert.equal(result.hasAlternationReDoS, true);
	});

	it("keeps provably disjoint negated sets safe", () => {
		assert.equal(inspect("([^0-9]|[0-9])+").safe, true);
		assert.equal(inspect("([^0-9]|[0])+").hasAlternationReDoS, false);
	});

	it("assumes overlap when a unicode property cannot prove exclusion", () => {
		// [^\p{N}] matches "a", so it overlaps with [a]. The property's
		// contents are unknown, which must not be treated as proof that the
		// code point is inside the property (and therefore outside the set).
		const result = inspect(String.raw`([^\p{N}]|a)+!`, { flags: "u" });
		assert.equal(result.safe, false);
		assert.equal(result.hasAlternationReDoS, true);
	});
});

describe("Analyze; repeated-group context through nested groups", () => {
	it("keeps sequential-overlap detection when a group is nested", () => {
		const flat = inspect("(.*?,){11}P");
		const nested = inspect("((.*?,)){11}P");
		assert.equal(flat.hasSequentialOverlap, true);
		assert.equal(nested.hasSequentialOverlap, true);
	});
});

// ── Parser: legacy octal escapes at the \377 boundary ──────────────────

describe("Parser; legacy octal escape boundaries", () => {
	it("splits a three-digit octal escape above 0o377", () => {
		// Annex B allows three octal digits only when the first is 0-3, so
		// \400 is space followed by "0", not U+0100.
		const cases: [string, number[]][] = [
			[String.raw`\400`, [32, 48]],
			[String.raw`\777`, [63, 55]],
			[String.raw`\1000`, [64, 48]],
			[String.raw`\4008`, [32, 48, 56]],
			[String.raw`\377`, [255]],
			[String.raw`\378`, [31, 56]],
			[String.raw`\0400`, [32, 48]],
		];
		for (const [pattern, expected] of cases) {
			const tokens = tokenize(pattern).branches[0]!;
			assert.deepEqual(
				tokens.map((t) => (t.kind === "char" ? t.value : -1)),
				expected,
				`${pattern} must split into the expected code points`,
			);
		}
	});

	it("keeps the original digits of an oversized backreference index", () => {
		// parseInt rounds above 2^53; re-stringifying the number would emit
		// "1e+21" instead of the digits that were written.
		const digits = "9".repeat(21);
		const tokens = tokenize(`\\${digits}`).branches[0]!;
		assert.equal(tokens.length, digits.length);
		for (const [i, token] of tokens.entries()) {
			assert.equal(token.kind, "char");
			if (token.kind === "char") {
				assert.equal(token.value, digits.charCodeAt(i));
			}
		}
	});
});

// ── Parser: legacy octal escapes inside character classes ───────────────

describe("Parser; legacy octal escapes in character classes", () => {
	it("parses octal escapes as code points, not literal digits", () => {
		const cases: [string, number[]][] = [
			[String.raw`[\1]`, [1]],
			[String.raw`[\10]`, [8]],
			[String.raw`[\010]`, [8]],
			[String.raw`[\0]`, [0]],
			[String.raw`[\377]`, [255]],
			[String.raw`[\400]`, [32, 48]],
			[String.raw`[\4778]`, [39, 55, 56]],
			[String.raw`[\8]`, [56]],
			[String.raw`[\9]`, [57]],
		];
		for (const [pattern, expected] of cases) {
			const set = tokenize(pattern).branches[0]![0] as CharSetNode;
			assert.deepEqual(
				set.members.map((m) => (m.kind === "char" ? m.value : -1)),
				expected,
				`${pattern} must hold the expected code points`,
			);
		}
	});

	it("keeps octal endpoints as a range", () => {
		const set = tokenize(String.raw`[\1-\3]`).branches[0]![0] as CharSetNode;
		assert.deepEqual(set.members, [{ kind: "range", from: 1, to: 3 }]);
	});
});

// ── Parser: quantifiers on downgraded escapes ───────────────────────────

describe("Parser; quantifiers on legacy octal escapes", () => {
	it("binds the quantifier to the escape's final character", () => {
		// V8 reads \18 as octal \1 followed by the literal "8", so {2}
		// repeats only the "8". Resolving the escape after quantifier
		// application must not drop the quantifier.
		const cases: [string, string[]][] = [
			[String.raw`\8{2}`, ["8", "88"]],
			[String.raw`\18{2}`, ["\u00018", "\u000188"]],
			[String.raw`\10{2}`, ["\b", "\b\b"]],
			[String.raw`\400{2}`, [" 0", " 00"]],
			[String.raw`(?<x>a)\k<x>{2}`, ["aa", "aaa"]],
		];
		for (const [pattern, probes] of cases) {
			assertEquivalent(pattern, probes);
		}
	});

	it("keeps the quantifier node in the AST", () => {
		const simple = tokenize(String.raw`\8{2}`).branches[0]![0];
		assert.equal(simple.kind, "repetition");
		if (simple.kind === "repetition") {
			assert.equal(simple.min, 2);
			assert.equal(simple.max, 2);
			assert.deepEqual(simple.child, { kind: "char", value: 56 });
		}

		const split = tokenize(String.raw`\18{2}`).branches[0]!;
		assert.equal(split.length, 2);
		assert.deepEqual(split[0], { kind: "char", value: 1 });
		assert.equal(split[1]!.kind, "repetition");

		const named = tokenize(String.raw`(?<x>a)\k<x>{2}`).branches[0]![1];
		assert.equal(named.kind, "repetition");
		if (named.kind === "repetition") {
			assert.deepEqual(named.child, { kind: "backreference", index: 1 });
		}
	});
});

// ── Analyzer: limit boundary stays unchanged ────────────────────────────

describe("Analyze; repetition limit boundaries", () => {
	it("keeps the inclusive limit boundary", () => {
		assert.equal(analyze(tokenize("a+"), { limit: 1 }).safe, true);
		assert.equal(analyze(tokenize("a+b+"), { limit: 1 }).safe, false);
		assert.equal(analyze(tokenize("a+b+"), { limit: 2 }).safe, true);
	});
});

describe("RegScope round trips and diagnostics", () => {
	it("keeps escaped digits separate from decimal references", () => {
		for (const flags of ["", "u", "v"]) {
			assertEquivalent("(a)\\1\\x32+", ["aa22", "\n", "a2"], flags);
			assertReparseStable("(a)\\1\\u0032", flags);
		}
	});
	it("distinguishes Unicode ranges from legacy code units", () => {
		for (const flags of ["u", "v"]) {
			assertEquivalent("[\\u{1F600}-\\u{1F603}]", ["😀", "😁", "😎"], flags);
			assertReparseStable("[\\uD83D\\uDE00]", flags);
		}
		assert.equal(tokenize("😀+").branches[0]!.length, 2);
		assert.equal(tokenize("😀+", "u").branches[0]!.length, 1);
	});
	it("preserves escaped literals inside v-mode string alternatives", () => {
		assertEquivalent("[\\q{a b|\\x7c}]", ["a b", "|", "a"], "v");
	});
	it("does not broaden duplicate members or explicit dot exclusions", () => {
		assertEquivalent("[____]", ["a", "0", "_"]);
		assertEquivalent("[^\\n\\r\\u2028\\u2029]", ["x", "\n"], "s");
	});
	it("respects matching options and scoped case modifiers", () => {
		assert.equal(inspect("(a|A)+", { ignoreCase: true }).safe, false);
		assert.equal(inspect("(?i:a+A+)+").safe, false);
		assert.equal(inspect("(?-i:a+A+)+", { flags: "i" }).safe, true);
	});
	it("protects surrounding text, references and unaffected repetitions", () => {
		assert.equal(inspect("(z(a|aa))+").fix, null);
		assert.equal(inspect("(a|aa)+\\1").fix, null);
		assert.equal(inspect("(a+b+)+(c+)+").fix, "(a+b+)+(c+)");
	});
	it("rejects cycles while allowing shared AST nodes", () => {
		const set = digits();
		assert.equal(analyze({ kind: "root", branches: [[set, set]] }).safe, true);
		set.members.push(set);
		assert.throws(() => analyze(set), /acyclic/);
		const rep: RepetitionNode = {
			kind: "repetition",
			min: 1,
			max: Infinity,
			greedy: true,
			child: digits(),
		};
		rep.child = rep;
		assert.throws(() => analyze(rep), /acyclic/);
	});
});
