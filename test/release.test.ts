import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { analyze, fix, generate, inspect, parse } from "../src/index.ts";

describe("Release acceptance", () => {
	for (const source of [
		"^(\\w+\\s?)*$",
		"^(?:a+b?)+$",
		"^(a+b?a+)+$",
		"^(?:a+b*)+$",
		"^(a+)+$",
		"(a+)+b",
		"(a+|b+)+",
	]) {
		it(`reports high risk for ${source}`, () => {
			const r = inspect(source);
			assert.equal(r.status, "unsafe");
			assert.equal(r.severity, "high");
			assert.ok(r.findings.some((f) => f.code === "nested-repetition"));
		});
	}
	for (const source of [
		"^(?:\\d{3}){2}$",
		"^(?:\\d{3})?$",
		"^(?:[A-Z]{2})+$",
		"^(?:ab|abc)?$",
		"^(?:ab|abc){0}$",
		"^(?:ab|abc){1}$",
		"^(?:ab|abc)$",
		"a{2}a{2}a{2}",
		"^(?:ab?)+$",
	]) {
		it(`leaves bounded deterministic syntax alone: ${source}`, () => {
			const r = inspect(source);
			assert.equal(r.status, "safe");
			assert.deepEqual(r.findings, []);
			assert.equal(r.hasAlternationReDoS, false);
			assert.equal(fix(source).fixed, null);
		});
	}
	it("does not suppress internal findings under an optional wrapper", () => {
		assert.equal(inspect("(?:(a+)+)?").status, "unsafe");
		assert.equal(inspect("(.*?,){11}P").hasSequentialOverlap, true);
	});
	it("reports UTF-16 offsets preserving escapes and distinct occurrences", () => {
		const p = "😀(\\x61+)+z(\\x61+)+";
		const r = inspect(p, { flags: "u" });
		assert.deepEqual(
			r.findings.map((f) => [f.start, f.end, f.fragment]),
			[
				[2, 10, "(\\x61+)+"],
				[11, 19, "(\\x61+)+"],
			],
		);
		assert.deepEqual(r.findings, analyze(parse(p, "u")).findings);
		assert.equal(
			analyze(structuredClone(parse(p, "u"))).findings[0]?.start,
			null,
		);
	});
	it("separates malformed syntax and configuration from a risk verdict", () => {
		assert.equal(inspect("(").error?.code, "invalid-syntax");
		assert.equal(
			inspect("abc", { flags: "uv" }).error?.code,
			"invalid-options",
		);
		assert.equal(inspect("a".repeat(100001)).error?.code, "too-complex");
		assert.equal(inspect("x", { limit: -1 }).error?.code, "invalid-options");
		assert.equal(inspect("(").status, "error");
		assert.equal(inspect("(").severity, "none");
		assert.deepEqual(inspect("(").findings, []);
	});
	it("keeps captures, match lengths and positions for supported rewrites", () => {
		for (const p of [
			"(a+)+",
			"^(a+)+$",
			"(?:a|aa|aaa)+",
			"x(?:a+)+a",
			"(\\x61+)+",
			"(?<run>a+)+",
		]) {
			const result = fix(p);
			assert.ok(result.fixed);
			assert.equal(inspect(p).fix, result.fixed);
			assert.equal(result.semanticChange, false);
			for (const text of [
				"",
				"a",
				"aa",
				"aaa",
				"aab",
				"baaa",
				"xaaaa",
				"aaaaa",
			]) {
				assert.deepEqual(
					new RegExp(result.fixed, "d").exec(text),
					new RegExp(p, "d").exec(text),
				);
			}
		}
	});
	it("declines changes to counts, captures, match order and optional groups", () => {
		for (const p of [
			"(a+){10}",
			"(a+)+a",
			"(a|aa)+",
			"(?:aa|a)+",
			"(a+)*",
			"(a+?)+",
			"(a+)+?",
			"(x+x+)+y",
			"(a|aa)+\\1",
		]) {
			assert.equal(fix(p).fixed, null, p);
		}
		assert.equal(fix(parse("(a+)+")).fixed, "(a+)");
	});
	it("round trips reserved punctuation in Unicode sets and string members", () => {
		for (const c of "!#$%&*+,.:;<=>?@^~\x60") {
			const pair = `\\x${c.charCodeAt(0).toString(16)}`.repeat(2);
			for (const p of [`[${pair}]`, `[\\q{${pair}}]`]) {
				const out = generate(parse(p, "v"));
				assert.equal(
					new RegExp(out, "v").exec(c + c)?.[0],
					new RegExp(p, "v").exec(c + c)?.[0],
				);
			}
		}
		assert.doesNotThrow(() => new RegExp(generate(parse("[a&&b]", "v")), "v"));
	});
});

it("escapes reserved punctuation beside a range boundary", () => {
	for (const p of ["[\\x21\\x21-a]", "[0-\\x3f\\x3f]"]) {
		const out = generate(parse(p, "v"));
		assert.deepEqual(parse(out, "v"), parse(p, "v"));
	}
});
