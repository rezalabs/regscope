#!/usr/bin/env node

import fs from "node:fs";
import { parseArgs } from "node:util";
import { inspect } from "../dist/index.js";

// Exit statuses. 1 is reserved for a ReDoS verdict, so automation can tell a
// finding apart from a broken invocation without parsing stderr.
const EXIT_UNSAFE = 1;
const EXIT_USAGE = 2;

const USAGE = "Usage: regscope [options] <regex> | regscope [options] --stdin";

const HELP = `${USAGE}

Parse, inspect, and fix regular expressions: detect ReDoS vulnerabilities,
explain findings, or suggest a conservative rewrite.

When called without options, performs a quick safety check and exits with a
status code (0 = safe, 1 = unsafe). Use --analyze for a full diagnostic report
or --fix to request a conservative rewrite.

Exit codes:
  0  No finding reaches the threshold, or a fix was produced
  1  Finding at threshold or above, or no fix available
  2  Invalid pattern, invalid arguments, or an internal error

Options:
  -v, --version          Display the version number
  -h, --help             Display this help message
  -a, --analyze          Write a JSON analysis report to stdout and a
                         human-readable summary to stderr
      --batch            Read one pattern per line from stdin or a file
      --format <type>    text, json, jsonl or sarif (batch defaults to jsonl)
      --fail-on <level>  low (default), high or critical
      --explain          Show finding codes, offsets and guidance
      --config <file>    JSON file with limit, flags and failOn defaults
  -f, --fix              Print a conservative rewrite when available, or
                         the original pattern if no risk was found
  -l, --limit <n>        Maximum allowed repetitions before flagging (default: 25)
      --flags <flags>    RegExp flags for the pattern; u and v select the syntax
                         mode, i affects case folding and s enables dotAll
      --stdin            Read one pattern from stdin, removing one final newline
  <regex>                Pattern source without /delimiters/

Examples:
  regscope '(a+)+'                      Quick safety check (exit code indicates safe/unsafe)
  regscope -a '(a+)+'                   Detailed analysis report
  regscope -a '(a+)+' | jq .severity    Pipe the JSON report into jq
  regscope -f '(a+)+'                Auto-fix output
  regscope -l 50 '(a+)+'                Custom repetition limit
  regscope --flags v '[[a-z]--[aeiou]]' Parse a v-mode set subtraction
  regscope --batch patterns.txt --fail-on high
  regscope --batch --format sarif patterns.txt
  regscope -- '-a+'                      Use -- before a pattern that starts with a dash`;

let opts;
let positionals;
try {
	({ values: opts, positionals } = parseArgs({
		allowPositionals: true,
		options: {
			stdin: { type: "boolean" },
			batch: { type: "boolean" },
			format: { type: "string" },
			"fail-on": { type: "string" },
			explain: { type: "boolean" },
			config: { type: "string" },
			version: { type: "boolean", short: "v", default: false },
			help: { type: "boolean", short: "h", default: false },
			analyze: { type: "boolean", short: "a", default: false },
			fix: { type: "boolean", short: "f", default: false },
			limit: { type: "string", short: "l", default: undefined },
			flags: { type: "string", default: undefined },
		},
	}));
} catch (err) {
	console.error(`Error: ${err.message}`);
	console.error(
		"Tip: quote the pattern, and put -- before a pattern that starts with a dash (regscope -- '-a+').",
	);
	console.error("Run regscope --help for usage.");
	process.exit(EXIT_USAGE);
}

if (opts.help) {
	console.log(HELP);
	process.exit(0);
}

if (opts.version) {
	try {
		const pkgPath = new URL("../package.json", import.meta.url);
		const { version } = JSON.parse(fs.readFileSync(pkgPath, "utf-8"));
		console.log(version);
		process.exit(0);
	} catch {
		console.error("regscope: Unable to read version from package.json.");
		process.exit(EXIT_USAGE);
	}
}

if (opts.stdin && positionals.length) {
	console.error("Error: use either --stdin or a regex argument, not both.");
	process.exit(EXIT_USAGE);
}
if (!opts.batch && !opts.stdin && positionals.length === 0) {
	console.error("Error: Missing regex argument.");
	console.error(USAGE);
	console.error("Run regscope --help for details.");
	process.exit(EXIT_USAGE);
}

if (positionals.length > 1) {
	console.error(
		"Error: Too many positional arguments. Quote the pattern so the shell passes it as a single argument.",
	);
	console.error(USAGE);
	console.error("Run regscope --help for details.");
	process.exit(EXIT_USAGE);
}

const levels = ["none", "low", "high", "critical"];
const guidance = {
	"nested-repetition":
		"Use one repetition or a required separator that cannot be consumed by the repeated part.",
	"overlapping-alternatives":
		"Factor out shared prefixes and check capture order.",
	"sequential-overlap": "Use a character class that excludes the delimiter.",
	"repetition-limit":
		"Review the repetition count before raising the configured limit.",
};
function usage(message) {
	console.error("Error:", message);
	process.exit(EXIT_USAGE);
}
function sarif(records, file) {
	const results = [];
	for (const { line, pattern, report } of records) {
		const issues = report.error ? [report.error] : report.findings;
		for (const f of issues) {
			const region = { startLine: line };
			if (f.start != null && f.end > f.start) {
				region.startColumn = f.start + 1;
				region.endColumn = f.end + 1;
			}
			const item = {
				ruleId: f.code,
				level: report.error || f.severity !== "low" ? "error" : "warning",
				message: { text: file ? f.message : `Pattern ${line}: ${f.message}` },
				properties: { severity: f.severity ?? "none", line, pattern },
			};
			if (file)
				item.locations = [
					{
						physicalLocation: {
							artifactLocation: {
								uri: file.split(/[\\/]/).map(encodeURIComponent).join("/"),
							},
							region,
						},
					},
				];
			results.push(item);
		}
	}
	return {
		version: "2.1.0",
		runs: [
			{
				tool: { driver: { name: "RegScope" } },
				columnKind: "utf16CodeUnits",
				results,
			},
		],
	};
}
function singleText(pattern, report) {
	if (report.error) {
		console.error("Error:", report.error.message);
		return;
	}
	if (opts.fix && !opts.analyze) {
		if (report.fix !== null) {
			console.log(report.fix);
			console.error(
				"Note: test the rewrite on representative inputs and review it before adopting.",
			);
		} else if (report.safe) {
			console.log(pattern);
			console.error("Pattern is already safe; no fix needed.");
		} else {
			console.error("Could not auto-fix this pattern.");
			for (const reason of report.reasons) console.error(`  • ${reason}`);
			console.error("Use --analyze or --explain to review it manually.");
		}
		return;
	}
	if (opts.analyze) {
		if (opts.fix) console.error("Note: --fix is ignored with --analyze.");
		console.error(
			report.safe
				? "✓ Pattern is safe."
				: `✗ Pattern is unsafe (severity: ${report.severity}).`,
		);
		for (const reason of report.reasons) console.error(`  • ${reason}`);
		if (report.fix) console.error(`Suggested fix: ${report.fix}`);
	} else {
		console.log(report.safe ? "✓ safe" : `✗ ${report.severity}`);
		if (!report.safe && !opts.explain) {
			console.error(report.reasons[0]);
			console.error(
				report.fix
					? "Hint: review --fix or run --analyze for details."
					: "Hint: run --analyze for details.",
			);
		}
	}
}
function explain(report, line) {
	for (const f of report.findings) {
		console.error(
			`Line ${line} [${f.start}, ${f.end}) ${f.code} ${JSON.stringify(f.fragment)}`,
		);
		console.error(`${f.message} ${guidance[f.code]}`);
	}
}
try {
	const config =
		opts.config === undefined
			? {}
			: JSON.parse(fs.readFileSync(opts.config, "utf8"));
	if (
		!config ||
		typeof config !== "object" ||
		Array.isArray(config) ||
		Object.keys(config).some(
			(key) => !["limit", "flags", "failOn"].includes(key),
		)
	)
		usage("Expected a JSON object with limit, flags or failOn.");
	const limit = opts.limit === undefined ? config.limit : Number(opts.limit);
	if (
		(opts.limit !== undefined && !/^[1-9]\d*$/.test(opts.limit)) ||
		(limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
	)
		usage("--limit must be a positive integer within the safe integer range.");
	const flags = opts.flags ?? (config.flags === undefined ? "" : config.flags);
	if (typeof flags !== "string") usage("--flags must be valid RegExp flags.");
	try {
		new RegExp("", flags);
	} catch {
		usage("--flags must be valid RegExp flags.");
	}
	const threshold = levels.indexOf(
		opts["fail-on"] ?? (config.failOn === undefined ? "low" : config.failOn),
	);
	if (threshold < 1) usage("--fail-on must be low, high or critical.");
	const format =
		opts.format ?? (opts.analyze ? "json" : opts.batch ? "jsonl" : "text");
	if (!["text", "json", "jsonl", "sarif"].includes(format))
		usage("Unknown output format.");
	if (opts.batch && opts.fix)
		usage(
			"--fix requires a single pattern. Batch reports include suggested fixes.",
		);
	if (opts.fix && opts.format && !opts.analyze)
		usage("--fix writes a pattern. Omit --format.");
	if (opts.analyze && opts.format && opts.format !== "json")
		usage("Select --analyze or --format.");
	const file = opts.batch ? positionals[0] : undefined;
	const input =
		opts.batch || opts.stdin
			? fs.readFileSync(file ?? 0, "utf8")
			: positionals[0];
	const patterns = opts.batch
		? input.length
			? input.replace(/\r?\n$/, "").split(/\r?\n/)
			: []
		: [opts.stdin ? input.replace(/\r?\n$/, "") : input];
	if (!patterns.length) usage("Empty batch. Provide one pattern per line.");
	const records = [];
	let status = 0;
	for (const [index, pattern] of patterns.entries()) {
		const report = inspect(pattern, { flags, limit });
		const line = index + 1;
		const record = { line, pattern, report };
		if (report.error) status = EXIT_USAGE;
		else if (
			opts.fix && !opts.analyze
				? !report.safe && report.fix === null
				: levels.indexOf(report.severity) >= threshold
		)
			status = Math.max(status, EXIT_UNSAFE);
		if (format === "jsonl") console.log(JSON.stringify(record));
		else if (format === "sarif" || format === "json") records.push(record);
		if (!opts.batch && (format === "text" || opts.analyze))
			singleText(pattern, report);
		if (opts.batch && format === "text")
			console.log(
				line,
				report.status,
				report.severity,
				JSON.stringify(pattern),
				report.error?.message ?? "",
			);
		if (opts.explain) explain(report, line);
	}
	if (format === "json")
		console.log(
			JSON.stringify(opts.batch ? records : records[0].report, null, 2),
		);
	if (format === "sarif") console.log(JSON.stringify(sarif(records, file)));
	process.exitCode = status;
} catch (err) {
	console.error("Error:", err instanceof Error ? err.message : String(err));
	process.exitCode = EXIT_USAGE;
}
