# RegScope CLI

After [installing the package](../README.md#install-from-git), prefix these examples with `npx --no-install` or run them from an npm script. In a checkout, run `npm ci` once to build the package, then use `node bin/regscope.js`.

## Input

```sh
regscope '^[a-z]+$'
regscope --flags i '(a|A)+'
regscope -- '-a+'
printf '%s\n' '(a+)+' | regscope --stdin --analyze
regscope --batch patterns.txt --fail-on high > results.jsonl
```

Pass pattern source without surrounding slashes. Use `--` before dash-leading patterns. Single quotes preserve backslashes in a POSIX shell. A literal dash is a pattern.

- `--stdin` reads one UTF-8 expression, removing one final LF or CRLF. Other whitespace survives. An empty stream represents the empty expression.
- `--batch [file]` reads one expression per LF or CRLF line from a file or standard input. Empty lines are empty patterns. An empty file is an error. The flags apply to every row. Use separate batches for different flags.
- Reports include the original input in batch mode. Treat reports containing sensitive patterns accordingly.

## Options

| Option | Effect |
| --- | --- |
| `-h`, `--help` | Print usage. |
| `-v`, `--version` | Print the installed version. |
| `-a`, `--analyze` | Print JSON. For a single expression also print a summary to stderr. Takes precedence over `--fix`. |
| `--format text\|json\|jsonl\|sarif` | Choose the output format. Use this alone for machine output. |
| `--explain` | Write codes, fragments, UTF-16 offsets and guidance to stderr. |
| `--fail-on low\|high\|critical` | Change the minimum finding severity for exit 1. Defaults to low. |
| `-f`, `--fix` | Print a reviewed rewrite or pass through an already passing expression. Single input only. |
| `-l`, `--limit n` | Quantifier count threshold, a positive safe integer. Defaults to 25. |
| `--flags flags` | JavaScript flags including `i` for case folding, `s` for dotAll, and `u` or `v` for Unicode syntax. |
| `--config file` | Load JSON defaults. Explicit options override the file. |

## Output and status

Single checks default to text. JSON returns the [analysis report](api.md#analysisresult) directly. Batch JSON returns an array of records. JSON Lines, the batch default, writes one record per line with `line` (one-based), `pattern` and `report`. SARIF 2.1.0 emits one result per finding or analysis error. Give a repository-relative batch filename for file annotations. Standard input has no file location.

| Exit | Meaning |
| --- | --- |
| 0 | No finding reached the threshold, or fix mode produced a pattern. |
| 1 | At least one finding reached the threshold, or a requested fix was unavailable. |
| 2 | Invalid input, options, file access or analysis failure. Takes precedence across a batch. |

A threshold changes only the exit code. In fix mode an unresolved warning always exits 1 with empty stdout. Review suggested changes before adopting them.

## Shared project settings

Save a JSON file such as `regscope.json`. Only the following keys are accepted.

```json
{"flags":"u","limit":30,"failOn":"high"}
```

```sh
regscope --config regscope.json --batch patterns.txt --format sarif > results.sarif
regscope --config regscope.json --fail-on low --explain '^(a+)+$'
regscope --fix '(a+)+'   # prints (a+)
```

For CI, redirect stdout directly to preserve the CLI exit status. If piping through another command in Bash, enable `set -o pipefail`.
