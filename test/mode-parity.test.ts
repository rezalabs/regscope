// ── Syntax-mode parity with the host engine ──────────────────────────────
// Every pattern is checked against V8 in all three syntax modes: acceptance
// must match exactly, and parse → generate must preserve matching behaviour.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generate } from "../src/generator.ts";
import { tokenize } from "../src/parser.ts";

const MODES = ["", "u", "v"] as const;

/** Strings that distinguish the mode-sensitive constructs. */
const PROBES = [
	"",
	"a",
	"b",
	"c",
	"z",
	"0",
	"8",
	"9",
	"-",
	"&",
	"|",
	"(",
	")",
	"[",
	"]",
	"{",
	"}",
	"/",
	" ",
	"\\",
	"q",
	"p",
	"k",
	"n",
	"P",
	"A",
	"\u0000",
	"\u0001",
	"\u0008",
	"\u001f",
	"\t",
	"\n",
	"\\c",
	"\\c1",
	"\\c@",
	"\\cA",
	"\\q{ab}",
	"\\k<n>",
	"k<n>",
	"p{L}",
	"abc",
	"aa\u0008",
	"u".repeat(41),
	"\u{1f600}",
];

const PATTERNS = [
	// Unescaped braces and brackets are literals only in Annex B.
	"]",
	"}",
	"{",
	"a{",
	"a{,2}",
	"a{2,1}",
	"a{2}",
	"a{2,}",
	"a*",
	"a+",
	"a??",
	"a**",
	"\\",
	// Predefined sets and assertions.
	"\\d",
	"\\D",
	"\\w",
	"\\W",
	"\\s",
	"\\S",
	"\\b",
	"\\B",
	"^a$",
	".",
	"a|b",
	"()",
	// Legacy octal and decimal escapes.
	"\\0",
	"\\00",
	"\\01",
	"\\08",
	"\\1",
	"\\2",
	"\\9",
	"\\10",
	"\\377",
	"\\400",
	"(a)\\1",
	"(a)\\2",
	"(a)(b)\\2",
	"\\1{2}",
	"\\18{2}",
	"(a)\\18{2}",
	// Character escapes.
	"\\x41",
	"\\x4",
	"\\xZZ",
	"\\u0041",
	"\\u{41}",
	"\\u{110000}",
	"\\u",
	"\\uZZZZ",
	"\\n",
	"\\t",
	"\\\\.",
	"\\^",
	"\\$",
	"\\|",
	"\\.",
	// Control escapes.
	"\\cA",
	"\\ca",
	"\\c1",
	"\\c@",
	"\\c_",
	"\\c",
	"\\c(",
	// Named references.
	"\\k",
	"\\k<n>",
	"(?<n>a)\\k<n>",
	"(?<n>a)\\k<m>",
	"(?<n>a)\\k<n",
	"(?<n>a)\\k<n>{2}",
	"\\k<n>{2}",
	// Properties and v-mode strings.
	"\\p{L}",
	"\\P{N}",
	"\\p",
	"\\p{}",
	"\\q",
	"\\q{ab}",
	// Identity escapes.
	"\\a",
	"\\-",
	"\\]",
	"\\/",
	"\\_",
	// Classes: ranges, hyphens, literals.
	"[a]",
	"[]",
	"[^]",
	"[a-z]",
	"[z-a]",
	"[a-]",
	"[-a]",
	"[--a]",
	"[---a]",
	"[a--b]",
	"[a---b]",
	"[\\-]",
	"[\\-\\-]",
	"[a\\--b]",
	"[a\\-b]",
	"[a\\---b]",
	// Classes: escapes.
	"[\\d]",
	"[\\D]",
	"[\\w]",
	"[\\s]",
	"[\\b]",
	"[\\B]",
	"[\\1]",
	"[\\01]",
	"[\\0]",
	"[\\8]",
	"[\\9]",
	"[\\400]",
	"[\\377]",
	"[\\cA]",
	"[\\c1]",
	"[\\c@]",
	"[\\c]",
	"[\\p{L}]",
	"[\\P{N}]",
	"[\\p]",
	"[\\p{}]",
	"[\\q{ab}]",
	"[\\q{}]",
	"[\\q{a|b}]",
	"[\\q{a|}]",
	"[\\q{a[b}]",
	"[\\q{\\-}]",
	"[\\q]",
	"[\\k]",
	"[\\x41]",
	"[\\u0041]",
	"[\\u{41}]",
	"[a\\u{41}]",
	// Classes: identity escapes that differ per mode.
	"[a|b]",
	"[a(b)]",
	"[a{b}]",
	"[a/b]",
	"[a&b]",
	"[\\&]",
	"[\\^]",
	"[\\]]",
	"[\\[]",
	// v-mode set operations.
	"[a&&b]",
	"[a--b]",
	"[a&&b&&c]",
	"[a--b--c]",
	"[a&&b--c]",
	"[a--b&&c]",
	"[a&&]",
	"[&&a]",
	"[a&&bc]",
	"[ab&&c]",
	"[a-c&&b]",
	"[a&&b-c]",
	"[[a-z]&&[ab]]",
	"[a-z&&[ab]]",
	"[[a]&&b]",
	"[a&&[b]]",
	"[[a]c]",
	"[a[b]]",
	"[[a]]",
	"[[^a]]",
	"[[]]",
	"[a&&[b]c]",
	"[^a&&b]",
	"[&&]",
	"[a&&&b]",
	"[\\q{a}--\\q{b}]",
	"[a&&\\&]",
	"[^a&&b]",
];

describe("Parser; syntax-mode parity with the engine", () => {
	for (const flags of MODES) {
		const label = flags === "" ? "Annex B" : flags;

		it(`matches engine acceptance and behaviour in ${label} mode`, () => {
			for (const pattern of PATTERNS) {
				const source = `${label} mode: ${JSON.stringify(pattern)}`;

				let native: RegExp | null = null;
				let nativeError: unknown = null;
				try {
					native = new RegExp(pattern, flags);
				} catch (err) {
					nativeError = err;
				}

				let rebuilt: RegExp | null = null;
				let parseError: unknown = null;
				try {
					rebuilt = new RegExp(generate(tokenize(pattern, flags)), flags);
				} catch (err) {
					parseError = err;
				}

				if (nativeError !== null) {
					assert.notEqual(
						parseError,
						null,
						`${source} is invalid in this mode but the parser accepted it`,
					);
					continue;
				}

				assert.equal(
					parseError,
					null,
					`${source} must parse: ${parseError instanceof Error ? parseError.message : ""}`,
				);

				for (const probe of PROBES) {
					assert.equal(
						rebuilt!.test(probe),
						native!.test(probe),
						`${source} disagreed on ${JSON.stringify(probe)}`,
					);
				}
			}
		});
	}
});
