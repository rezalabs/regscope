# RegScope

[![CI](https://github.com/rezalabs/regscope/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/rezalabs/regscope/actions/workflows/ci.yml) [![License](https://img.shields.io/github/license/rezalabs/regscope.svg)](https://github.com/rezalabs/regscope/blob/main/LICENSE) [![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org/)

RegScope parses JavaScript regular expressions, flags patterns that may cause excessive backtracking, and suggests rewrites. Use the CLI in scripts or the typed ES module in your application. It has no runtime dependencies.

## Install from Git

Use **Node.js 22 or newer** and Git. Add `allow-git=root` to your project's `.npmrc` because npm 12 and later block Git dependencies by default:

```ini
allow-git=root
```

Install the tagged release in your project, then verify the installed CLI.

```sh
npm install 'git+https://github.com/rezalabs/regscope.git#v1.0.1'
npx --no-install regscope --version
# 1.0.1
```

Installation runs the package's `prepare` script, which builds the JavaScript, source maps, and TypeScript declarations during install. Commit your project's lockfile to keep the resolved Git commit pinned.

To try a downloaded checkout, run `npm ci` from its root to build it, then run `node bin/regscope.js --help`. From another project, use `npm install /path/to/regscope` to link the checkout.

## First check

Pass the pattern source without surrounding slashes. Use `--flags` for flags and single quotes in a POSIX shell to preserve backslashes.

```sh
npx --no-install regscope '^[a-z]+$'       # ✓ safe, exit 0
npx --no-install regscope '(a+)+'           # ✗ high, exit 1
npx --no-install regscope --flags i '(a|A)+'
printf '%s\n' '(a+)+' | npx --no-install regscope --stdin --analyze
```

`--analyze` writes JSON to stdout and explanations to stderr. Exit code 2 means the command, options, file access, or pattern failed.

```js
import { inspect } from 'regscope';

const result = inspect(/(a+)+/);
console.log(result.safe, result.severity, result.fix); // false high (a+)
```

**Check `status` first.** An invalid pattern produces `status: "error"`, `safe: false` and no risk rating. A safe verdict means the checks found no warning. Static analysis can miss expensive patterns and flag harmless ones. Review suggestions against your matching and capture tests before adopting them.

## Investigate a warning

```sh
npx --no-install regscope --explain '^(a+)+$'
```

RegScope highlights `(a+)+` at offsets 1 through 5. Both repetitions can consume the same characters. Anchors constrain where a match begins and ends, but the engine can still try many ways of splitting a run between iterations.

```js
import { inspect } from 'regscope';

const report = inspect(/^(a+)+$/);
if (report.error) throw new Error(report.error.message);
for (const { code, severity, start, end, fragment } of report.findings) {
  console.log(code, severity, start, end, fragment);
}
// nested-repetition high 1 6 (a+)+
```

Each finding uses a zero-based UTF-16 start and an exclusive end. For a string input, `pattern.slice(start, end)` gives the exact fragment. For a RegExp object, use its `.source`.

## Check a collection in CI

Save one pattern per line in `patterns.txt`. Run either command from a project that has RegScope installed.

```sh
npx --no-install regscope --batch patterns.txt --fail-on high > results.jsonl
npx --no-install regscope --batch patterns.txt --format sarif > results.sarif
```

The threshold controls the exit code. All findings remain in the report. Exit 1 indicates a finding at or above the threshold. Exit 2 takes precedence if any pattern cannot be analyzed. See the [CLI reference](./docs/cli.md) for configuration, input rules and examples.

## Understanding the report

| Finding code | What to review |
| --- | --- |
| `nested-repetition` | Variable-length matches inside a loop. Check whether an optional separator can disappear. |
| `overlapping-alternatives` | Branches sharing a prefix within a repeated expression. Check which alternatives can consume the same input. |
| `sequential-overlap` | A repetition can consume text needed later. Consider excluding delimiters from the repeated class. |
| `repetition-limit` | The pattern exceeds your quantifier count budget. The default is 25. |

The highest finding determines the severity. Structural findings are `high`. Nested repetition detected at depth three or more is `critical`. A count warning is `low` up to twice the limit and `high` above that. Anchors and trailing literals are informational. A report with no findings has severity `none`, including error reports.

## Request a rewrite

```js
import { fix, parse, generate } from 'regscope';

fix('(a+)+').fixed;                 // '(a+)'
fix('(?:a|aa|aaa)+').fixed;         // 'a+'
fix('(a|aa)+').fixed;               // null, capture must be preserved
fix(/^(?:\d{3}){2}$/).fixed;        // null, already passes
generate(parse('(?:a|b)+'));        // '(?:a|b)+'
```

RegScope only suggests a small set of greedy rewrites and rechecks the result. It leaves the original text outside the edit intact. When `fixed` is null, check `safe` to distinguish an unchanged passing pattern from one requiring review. Run `inspect()` for the diagnosis.

### Configuration

RegScope works out of the box. The optional `limit` parameter caps the number of repetitions a pattern may contain; it must be a non-negative number and defaults to 25 (`Infinity` opts out of the count check):

```javascript
import { inspect } from 'regscope';

const result = inspect('(a+)+', { limit: 50 });

// String patterns are unicode-unaware by default; pass flags for u/v syntax.
const vMode = inspect('[[a-z]--[ab]]+', { flags: 'v' });

// A RegExp carries its own flags, so `i` and `s` shape the verdict.
inspect(/(a|A)+b/i);   // => safe: false (case folding makes a/A one domain)
inspect(/.*\n.*\n.*X/s); // => safe: false (dotAll lets . consume the delimiters)
```

The parser applies dotAll (`s`) when it builds character sets. When using `analyze()` directly, pass `{ ignoreCase: true }` for case-insensitive matching. The convenience functions read both flags automatically from a `RegExp` or the `flags` option.

## API Reference

Every public function is fully typed and has a corresponding set of unit tests.

| Function | Input | Output | Purpose |
| --- | --- | --- | --- |
| `parse` | `string`, `flags?` | `RootNode` | Tokenize regex into AST |
| `generate` | `Node` | `string` | Reconstruct regex from AST |
| `inspect` | `string \| RegExp` | `AnalysisResult` | Parse + analyze + suggest fix |
| `fix` | `string \| RegExp \| Node` | `FixResult` | Request a conservative rewrite |
| `analyze` | `Node` | `AnalysisResult` | Analyze pre-parsed AST |
| `digits`, `wordChars`, `whitespace`, `lineTerminators`, `dot`, `negate` | - | `CharSetNode` | Build character-set AST nodes |

See the [tests](test/) for worked edge cases and the following references for details.

- **[`docs/` directory](./docs)** for detailed markdown references
- **[docs/api.md](./docs/api.md)** for the full API reference
- **[docs/ast.md](./docs/ast.md)** for AST node type documentation
- **[docs/cli.md](./docs/cli.md)** for CLI usage and options
- **[docs/syntax.md](./docs/syntax.md)** for supported regex syntax
- **[docs/errors.md](./docs/errors.md)** for error handling details

## Security

RegScope detects regular expressions that may cause catastrophic backtracking so you can reject, fix, or sandbox them before execution. It does not make a pattern safe by itself.

To report a vulnerability in RegScope, email [security@rezalabs.com](mailto:security@rezalabs.com) as described in [`SECURITY.md`](./SECURITY.md). Do not report vulnerabilities in public.

## Development

Run `npm ci`, then `npm test`. `npm ci` builds `dist/` through the `prepare` script. Use `npm run lint`, `npm run typecheck`, and `npm run knip` for static checks, and `npm run compile` to rebuild the output. Node.js 22 or newer is required. CI runs these checks on supported Node versions and operating systems, plus dependency audits and a Git install smoke test.

Notable changes between versions are documented in [`CHANGELOG.md`](./CHANGELOG.md). The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/): a major version signals a breaking change to the public API.

### Measuring performance

Run `npm run benchmark` against the compiled library. Each case has 100 warmup calls and seven timed batches of 500 calls. The script prints the median microseconds per `inspect()` call. It measures analysis without executing the pattern on subject data.

A reference run on Node 26.15.1, win32 x64 took about 5.6 µs for the fixed-count validator, 11.7 µs for the nested example, 9.6 µs for alternatives, 14.4 µs for sequential overlap and 394.5 µs for a 1,000-character literal. Timings depend on hardware, load and runtime. Measure your own patterns before setting latency budgets. Parsing accepts up to 100,000 UTF-16 code units. Large trees and many alternatives can cost substantially more than these examples.

## Development Process

This project is built by [RezaLabs](https://rezalabs.com) with heavy assistance from large language models. Architecture, implementation, tests, and documentation are drafted through iterative prompting, and RezaLabs reviews every change before it lands.

- RezaLabs reviews and approves every commit and every release. AI proposes changes, and RezaLabs accepts, rejects, or rewrites them.
- RezaLabs owns every result. A defect is a failure of review, and RezaLabs fixes it as its own.
- The goal is deliberate: to show what AI-assisted engineering produces when it is held to strict standards of correctness, testing, and documentation.

## Contributing

RezaLabs does not accept outside contributions to this project. Pull requests, issues, and discussions are turned off.

Report security vulnerabilities privately as described in [`SECURITY.md`](./SECURITY.md).

## Support

If this project saves you time, you can support its continued development on [Ko-fi](https://ko-fi.com/rezalabs).

## License

MIT License: see [`LICENSE`](./LICENSE).

Copyright (c) 2026 RezaLabs
