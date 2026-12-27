// ── CLI Tests ─────────────────────────────────────────────────────────────
// Verifies bin/regscope.js end to end: exit codes, stdout/stderr
// stream discipline, and error paths. Builds dist/ once before running
// because the binary imports the compiled output.

import assert from "node:assert/strict";
import { execSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const binPath = path.join(root, "bin", "regscope.js");

type CliResult = {
	status: number | null;
	stdout: string;
	stderr: string;
};

function runCli(args: string[], input?: string): CliResult {
	const result = spawnSync(process.execPath, [binPath, ...args], {
		cwd: root,
		input,
		encoding: "utf-8",
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

describe("CLI", () => {
	before(() => {
		execSync("npm run compile", { cwd: root, stdio: "ignore" });
	});

	// `compile` cleans `dist` first, so a module deleted from `src` cannot keep
	// shipping in the Git dependency. The stale file is written here because
	// a fresh checkout has none, so only a real rebuild can prove the contract.
	it("removes compiled output left behind by a deleted module", () => {
		const stale = path.join(root, "dist", "deleted-module.js");
		fs.writeFileSync(stale, "// orphaned output\n");
		execSync("npm run compile", { cwd: root, stdio: "ignore" });
		assert.equal(fs.existsSync(stale), false, "build must clean dist first");

		const emitted = fs
			.readdirSync(path.join(root, "dist"))
			.filter((name) => name.endsWith(".js"))
			.map((name) => name.replace(/\.js$/, ""));
		assert.ok(emitted.length > 0, "the build emitted no JavaScript");
		for (const moduleName of emitted) {
			assert.ok(
				fs.existsSync(path.join(root, "src", `${moduleName}.ts`)),
				`dist/${moduleName}.js has no src/${moduleName}.ts`,
			);
		}
	});

	// ── Quick safety check ──────────────────────────────────────────

	describe("pipeline input", () => {
		it("reads a single pattern and strips only the final line ending", () => {
			const result = runCli(["--stdin", "--fix"], " a \r\n");
			assert.equal(result.status, 0);
			assert.equal(result.stdout, " a \n");
		});
		it("combines flag-aware analysis with stdin", () => {
			const result = runCli(["--stdin", "-a", "--flags", "i"], "(a|A)+\n");
			assert.equal(result.status, 1);
			assert.equal(JSON.parse(result.stdout).safe, false);
		});
		it("rejects ambiguous input and imprecise limits", () => {
			for (const args of [
				["--stdin", "a"],
				["-l", "9007199254740992", "a"],
			]) {
				const result = runCli(args, "b");
				assert.equal(result.status, 2);
				assert.equal(result.stdout, "");
			}
		});
	});

	describe("quick check", () => {
		it("exits 0 and prints safe verdict for a safe pattern", () => {
			const { status, stdout } = runCli(["^[a-z]+$"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "✓ safe");
		});

		it("exits 1 and prints severity for an unsafe pattern", () => {
			const { status, stdout, stderr } = runCli(["(a+)+"]);
			assert.equal(status, 1);
			assert.equal(stdout.trim(), "✗ high");
			assert.ok(stderr.includes("--analyze"), "hints at --analyze on stderr");
		});

		it("mentions --fix in the hint when an auto-fix exists", () => {
			const { status, stderr } = runCli(["(a+)+"]);
			assert.equal(status, 1);
			assert.ok(stderr.includes("--fix"));
		});

		it("accepts dash-leading patterns after --", () => {
			const { status, stdout } = runCli(["--", "-a+"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "✓ safe");
		});

		it("prints the top reason on stderr for an unsafe pattern", () => {
			const { status, stdout, stderr } = runCli(["(a+)+"]);
			assert.equal(status, 1);
			// stdout stays stable for scripts
			assert.equal(stdout.trim(), "✗ high");
			// stderr now carries the diagnostic reason, not just the hint
			assert.ok(stderr.includes("Nested repetition"), "shows the reason");
			assert.ok(stderr.includes("--analyze"), "still hints at --analyze");
		});
	});

	// ── Invalid patterns ────────────────────────────────────────────

	describe("invalid patterns", () => {
		it("reports a parse error instead of an unsafe verdict", () => {
			const { status, stdout, stderr } = runCli(["[abc"]);
			assert.equal(status, 2);
			assert.equal(stdout, "", "keeps stdout clean for scripts");
			assert.ok(stderr.includes("Unterminated character class"));
			assert.ok(!stderr.includes("severity"), "does not label it unsafe");
		});

		it("distinguishes a parse error from an unsafe verdict by exit status", () => {
			// 1 means the pattern was analyzed and found unsafe; 2 means the
			// invocation never produced a verdict.
			assert.equal(runCli(["(a+)+"]).status, 1);
			assert.equal(runCli(["[abc"]).status, 2);
		});
	});

	// ── Argument handling ───────────────────────────────────────────

	describe("argument handling", () => {
		it("rejects unknown options without a stack trace", () => {
			const { status, stderr } = runCli(["-x", "(a+)+"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("Unknown option"));
			assert.ok(stderr.includes("--help"));
			assert.ok(!stderr.includes("node:internal"), "no raw stack trace");
		});

		it("rejects a missing regex argument with usage guidance", () => {
			const { status, stdout, stderr } = runCli([]);
			assert.equal(status, 2);
			assert.equal(stdout, "");
			assert.ok(stderr.includes("Missing regex argument"));
			assert.ok(stderr.includes("Usage: regscope"));
		});

		it("rejects extra positional arguments and suggests quoting", () => {
			const { status, stderr } = runCli(["a+", "b+"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("Quote the pattern"));
		});

		it("prints the version with --version", () => {
			const { status, stdout } = runCli(["--version"]);
			assert.equal(status, 0);
			assert.match(stdout.trim(), /^\d+\.\d+\.\d+/);
		});

		it("prints help with --help", () => {
			const { status, stdout } = runCli(["--help"]);
			assert.equal(status, 0);
			assert.ok(stdout.includes("Usage: regscope"));
			assert.ok(stdout.includes("--analyze"));
		});
	});

	// ── --limit validation ──────────────────────────────────────────

	describe("--limit validation", () => {
		it("rejects trailing garbage", () => {
			const { status, stderr } = runCli(["-l", "50abc", "(a+)+"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("positive integer"));
		});

		it("rejects non-integer values", () => {
			const { status, stderr } = runCli(["-l", "5.7", "(a+)+"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("positive integer"));
		});

		it("rejects zero", () => {
			const { status, stderr } = runCli(["-l", "0", "(a+)+"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("positive integer"));
		});

		it("accepts a valid limit", () => {
			const { status, stdout } = runCli(["-l", "50", "^[a-z]+$"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "✓ safe");
		});
	});

	// ── Analyze mode ────────────────────────────────────────────────

	describe("analyze mode", () => {
		it("writes parseable JSON to stdout and the summary to stderr", () => {
			const { status, stdout, stderr } = runCli(["-a", "(a+)+"]);
			assert.equal(status, 1);
			const report = JSON.parse(stdout);
			assert.equal(report.safe, false);
			assert.equal(report.severity, "high");
			assert.equal(report.fix, "(a+)");
			assert.ok(stderr.includes("unsafe"));
			assert.ok(stderr.includes("Suggested fix: (a+)"));
		});

		it("exits 0 for a safe pattern", () => {
			const { status, stdout, stderr } = runCli(["-a", "^[a-z]+$"]);
			assert.equal(status, 0);
			const report = JSON.parse(stdout);
			assert.equal(report.safe, true);
			assert.ok(stderr.includes("safe"));
		});

		it("notes that --fix is ignored when combined with --analyze", () => {
			const { status, stdout, stderr } = runCli(["-a", "-f", "(a+)+"]);
			assert.equal(status, 1);
			assert.ok(stderr.includes("--fix is ignored"));
			assert.equal(JSON.parse(stdout).safe, false);
		});
	});

	// ── Fix mode ────────────────────────────────────────────────────

	describe("fix mode", () => {
		it("prints the fixed pattern and a behavior-change note", () => {
			const { status, stdout, stderr } = runCli(["-f", "(a+)+"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "(a+)");
			assert.ok(stderr.includes("review it before adopting"));
		});

		it("passes an already-safe pattern through unchanged", () => {
			const { status, stdout, stderr } = runCli(["-f", "^[a-z]+$"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "^[a-z]+$");
			assert.ok(stderr.includes("already safe"));
		});

		it("explains why an unfixable pattern is unsafe", () => {
			const { status, stdout, stderr } = runCli(["-f", "(ab|abc)+"]);
			assert.equal(status, 1);
			assert.equal(stdout, "", "keeps stdout clean when no fix exists");
			assert.ok(stderr.includes("Could not auto-fix"));
			assert.ok(stderr.includes("overlapping"), "lists the analysis reasons");
			assert.ok(stderr.includes("--analyze"));
		});
	});

	// ── --flags ─────────────────────────────────────────────────────

	describe("--flags", () => {
		it("parses a v-mode pattern when the flag is given", () => {
			const { status, stdout } = runCli(["--flags", "v", "[a--b]+"]);
			assert.equal(status, 0);
			assert.equal(stdout.trim(), "✓ safe");
		});

		it("rejects v-mode set syntax without the flag", () => {
			const { status, stdout, stderr } = runCli(["[a--b]+"]);
			assert.equal(status, 2);
			assert.equal(stdout, "");
			assert.ok(stderr.includes("Range out of order"));
		});

		it("applies u-mode strictness", () => {
			const { status, stderr } = runCli(["--flags", "u", "a{"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("Incomplete quantifier"));
		});

		it("rejects invalid flags", () => {
			const { status, stderr } = runCli(["--flags", "z", "a"]);
			assert.equal(status, 2);
			assert.ok(stderr.includes("--flags must be valid RegExp flags"));
		});
	});
});

describe("CI integrations", () => {
	it("continues batch output after errors and gives errors precedence", () => {
		const r = runCli(["--batch"], "abc\r\n(\r\n(a+)+\r\n");
		assert.equal(r.status, 2);
		const rows = r.stdout
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		assert.deepEqual(
			rows.map((row) => [row.line, row.report.status]),
			[
				[1, "safe"],
				[2, "error"],
				[3, "unsafe"],
			],
		);
	});
	it("threshold affects status only", () => {
		const r = runCli(["--limit", "1", "--fail-on", "high", "-a", "a+b+"]);
		assert.equal(r.status, 0);
		assert.equal(JSON.parse(r.stdout).severity, "low");
		assert.equal(runCli(["--fail-on", "high", "^(a+)+$"]).status, 1);
		assert.equal(runCli(["--fail-on", "critical", "("]).status, 2);
		assert.equal(runCli(["--fail-on", "other", "a"]).status, 2);
	});
	it("prints guidance separately from machine output", () => {
		const r = runCli(["--explain", "--format", "json", "^(a+)+$"]);
		assert.equal(JSON.parse(r.stdout).findings[0].fragment, "(a+)+");
		assert.match(r.stderr, /nested-repetition/);
		assert.match(r.stderr, /separator/);
	});
	it("reads config, allows overrides and emits SARIF locations", () => {
		const dir = fs.mkdtempSync(path.join(root, ".cli-test-"));
		try {
			const file = path.join(dir, "patterns.txt"),
				config = path.join(dir, "config.json");
			fs.writeFileSync(file, "abc\n^(a|A)+$\n");
			fs.writeFileSync(
				config,
				JSON.stringify({ flags: "i", failOn: "critical" }),
			);
			const args = ["--batch", file, "--config", config, "--format", "sarif"];
			const r = runCli(args);
			assert.equal(r.status, 0);
			const result = JSON.parse(r.stdout).runs[0].results[0];
			assert.equal(result.ruleId, "overlapping-alternatives");
			assert.deepEqual(result.locations[0].physicalLocation.region, {
				startLine: 2,
				startColumn: 2,
				endColumn: 8,
			});
			assert.equal(runCli([...args, "--fail-on", "high"]).status, 1);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
	it("preserves a six-digit validator and refuses capture deletion", () => {
		const source = "^(?:\\d{3}){2}$";
		assert.equal(runCli(["--fix", source]).stdout.trim(), source);
		const result = runCli(["--fix", "(a|aa)+"]);
		assert.equal(result.status, 1);
		assert.equal(result.stdout, "");
	});
});
