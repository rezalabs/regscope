# Error Handling

## Parse Errors

Invalid regex patterns produce a descriptive `SyntaxError` that names the pattern and, for some messages, the column. The mode column shows where the error occurs: Annex B is the default, and `u` or `v` selects a unicode grammar (see [Syntax Modes](./syntax.md#syntax-modes)). A pattern valid in one mode can be invalid in another, so the same construct may appear as a literal in Annex B and as an error in `u` or `v`.

| Error message | Example | Mode | Cause |
| --- | --- | --- | --- |
| `Invalid group, character '_' after '?'` | `(?_abc)` | all | Unrecognized character after `(?` |
| `Nothing to repeat` | `+`, `a++`, `a???` | all | Quantifier with nothing before it |
| `Unmatched )` | `hello)2u` | all | Closing paren without opening |
| `Unterminated group` | `(123` | all | Missing closing `)` |
| `Unterminated character class` | `[abc` | all | Missing closing `]` |
| `Range out of order in character class` | `[z-a]` | all | Range start greater than range end |
| `Numbers out of order in {} quantifier` | `a{5,3}` | all | Quantifier min greater than max |
| `Invalid capture group name` | `(?<1a>...)` | all | Name does not start with an identifier start |
| `Duplicate capture group name` | `(?<a>.)(?<a>.)` | all | Same name used twice |
| `Invalid capture group name` | `(?<name!abc)` | all | Name contains an invalid character or never closes with `>` |
| `Invalid capture group name` | `(?<a>.)\k<a` | all | `\k<name>` missing its closing `>` |
| `Invalid capture group name` | `\k<nonexistent>` | `u`, `v` | Reference to a group that does not exist |
| `Invalid capture group name` | `(?<a>x)\k<nonexistent>` | all | Any named group in the pattern makes the reference name mandatory |
| `\ at end of pattern` | `foo\` | all | Backslash with nothing after it |
| `Invalid Unicode escape` | `\u{110000}` | `u`, `v` | Code point above 0x10FFFF |
| `Invalid Unicode escape` | `\c1` | `u`, `v` | Control escape without an ASCII letter |
| `Invalid escape` | `\a` | `u`, `v` | Identity escape for a non-syntax character |
| `Unterminated \p{...} escape` | `\p{L` | `u`, `v` | Property escape missing `}` |
| `Invalid property name` | `\p{NotAProperty}` | `u`, `v` | Unknown property name |
| `Unterminated \q{...} escape` | `[\q{abc` | `v` | v-mode string escape missing `}` |
| `Invalid set operation in character class` | `[--a]`, `[a--]`, `[a&&--b]` | `v` | `--` or `&&` without two single-atom operands |
| `Invalid character class` | `[\d-z]` | `u`, `v` | A set-valued escape used as a range endpoint |
| `Lone quantifier brackets` | `a]`, `a}` | `u`, `v` | Unescaped `]` or `}` outside a class |
| `Incomplete quantifier` | `a{` | `u`, `v` | `{` that does not start a valid quantifier |
| `Regular expression too large` | over 100,000 UTF-16 code units (RangeError) | all | Memory protection |

All parse errors are instances of `SyntaxError` with a descriptive message:

```text
Invalid regular expression: /pattern/: Error message
Invalid regular expression: /pattern/: Error message at column N
```

## Argument Errors

The typed API rejects a value of the wrong kind at the call boundary instead of walking nothing or coercing it.

| Function | Condition | Error |
| --- | --- | --- |
| `parse()` | `pattern` is not a string | `TypeError` |
| `parse()` | `flags` is not a string | `TypeError` |
| `analyze()` | `ast` is not a well-formed AST node | `TypeError` |
| `analyze()` | `limit` is negative, `NaN`, or not a number | `TypeError` |

## Handling failures

`inspect()` returns `status: "error"`, `safe: false`, `severity: "none"`, an empty findings array and a populated `error`. Branch on the code to decide what to do.

| Code | Action |
| --- | --- |
| `invalid-syntax` | Correct the expression for the selected grammar. |
| `invalid-options` | Check flags and the numeric repetition limit. |
| `too-complex` | Reduce nesting or source length. |
| `analysis-failed` | Check input coercion and report unexpected failures. |

```js
import { inspect } from 'regscope';

const report = inspect('(');
if (report.status === 'error') console.error(report.error.code);
// invalid-syntax
```

`fix()` returns `safe: false` and `fixed: null` on failure. The lower-level functions throw for invalid arguments. `analyze()` rejects cyclic trees and malformed nodes. Use `Infinity` as the API count limit to disable only that check.

The CLI exits 2 for invalid arguments or any analysis error. In batch mode it still reports the remaining patterns. Use `--format json` or `--format jsonl` for programmatic diagnostics.
