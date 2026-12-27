# API Reference

## `parse(pattern, flags?)` → `RootNode`

Tokenizes a regex pattern into a typed AST. Every character, group, quantifier, assertion, and escape becomes an inspectable node. The optional `flags` string selects the syntax mode: `u` and `v` switch to the unicode-aware grammars, and a pattern without them is parsed as unicode-unaware (Annex B).

```js
import { parse } from 'regscope';

const ast = parse('\\d{3}-\\d{4}');
parse('[[a-z]--[ab]]', 'v'); // v-mode set subtraction
// RootNode with typed token tree
```

**Parameters:**

- `pattern` (`string`): The regex pattern string to parse (without delimiters).
- `flags` (`string`, optional): RegExp flags. Only `u` and `v` change the grammar. `s` changes how `.` is parsed, `i` is applied by `inspect()` and `fix()` during analysis, and `d`, `g`, `m`, `y` are validated and ignored.

**Returns:** [`RootNode`](./ast.md#root)

**Throws:** `SyntaxError` if the pattern is invalid in the selected mode, or if the flags are invalid. `TypeError` if `pattern` or `flags` is not a string. See [Error Handling](./errors.md).

---

## `generate(node)` → `string`

Reconstructs a regex string from an AST node. The inverse of `parse()`.

```js
import { generate, parse } from 'regscope';

generate({ kind: 'char', value: 97 });
// → 'a'

const ast = parse('\\d{3}');
generate(ast);
// → '\\d{3}'
```

**Parameters:**

- `node` ([`Node`](./ast.md)): Any AST node (RootNode or Token).

**Returns:** `string`

**Throws:** `Error` if the node contains an unknown token kind or set member kind.

---

## `inspect(pattern, opts?)` → `AnalysisResult`

Pass source text without delimiters or a RegExp. A RegExp supplies its own flags. For strings, pass `flags` and optionally `ignoreCase: true` to add case folding. The optional `limit` controls the quantifier count check.

```js
import { inspect } from 'regscope';

const report = inspect('^(a+)+$');
if (report.status === 'error') {
  console.error(report.error.code, report.error.message);
} else {
  for (const f of report.findings) {
    console.log(f.code, f.fragment, f.start, f.end);
  }
}
// nested-repetition (a+)+ 1 6
```

The function returns structured [errors](./errors.md) on failure. Branch on `status` before interpreting severity. Use `findings[].code` for automation. Explanatory text can change.

## `fix(pattern, opts?)` → `FixResult`

Pass source text, a RegExp or a parsed AST. Supply matching flags for string and AST input. AST input is regenerated before verification, so `original` may use normalized spellings.

```js
import { fix, parse } from 'regscope';

fix('(a+)+');
// { safe: true, fixed: '(a+)', original: '(a+)+', semanticChange: false }
fix(parse('(?:a|aa)+')).fixed; // 'a+'
fix('(a|aa)+').fixed;         // null, deleting a capture changes results
fix('(a+){10}').fixed;        // null, removing the count changes matches
```

Only top-level greedy plus groups qualify. A single repeated literal or simple class may lose a redundant outer plus. A capturing group must end the branch or immediately precede its final end anchor. Noncapturing repeated alternatives can collapse when the first branch is one literal and every branch consists of copies of that literal. Unsupported cases receive no rewrite. Every candidate must pass analysis under the same flags and limit.

`safe` describes the output if a rewrite exists, otherwise the input. Invalid input returns `safe: false` and `fixed: null`. Call `inspect()` for error details. Test supported rewrites with your own inputs.

---

## `analyze(ast, opts?)` → `AnalysisResult`

Analyzes an already-parsed AST node for ReDoS vulnerabilities. Same output shape as `inspect()` but skips the parsing step.

Pass the node `parse()` returned, not the pattern string or a `RegExp`: a value that is not an AST node is rejected with `TypeError` instead of being walked as an empty tree and reported safe. The whole tree is checked, so a node that carries only a `kind` string is rejected too.

`analyze()` cannot see the pattern's matching flags, so pass `ignoreCase: true` for a pattern compiled with `i`, or the analysis will treat `a` and `A` as separate characters. `inspect()` and `fix()` derive it from the pattern themselves.

```js
import { parse, analyze } from 'regscope';

const ast = parse('(a+)+');
const result = analyze(ast);

// The `i` flag folds `a` and `A` into one matching domain.
analyze(parse('(a|A)+b'), { ignoreCase: true }).safe; // => false
```

**Parameters:**

- `ast` ([`Node`](./ast.md)): A parsed AST node.
- `opts?` ([`AnalyzeOptions`](#analyzeoptions))

**Returns:** [`AnalysisResult`](#analysisresult)

**Throws:** `TypeError` when `ast` is not a well-formed AST node, or when `limit` is not a non-negative number (see [`AnalyzeOptions`](#analyzeoptions)).

---

## Character-set helpers

These helpers build the `charset` nodes described in [AST Node Types](./ast.md#charset), so a hand-written AST never needs to spell out code points. Each call returns a new node; `negate()` returns a copy with `negated` flipped and never mutates its input.

| Helper | Set it builds |
| --- | --- |
| `digits()` | `[0-9]` |
| `wordChars()` | `[_a-zA-Z0-9]` |
| `whitespace()` | Every character that `\s` matches |
| `lineTerminators()` | Every character that `.` excludes: LF, CR, U+2028, U+2029 |
| `dot()` | Any character except line terminators |
| `negate(set)` | The complement of `set` |

A charset that exactly matches a predefined set is rendered as its shorthand, so the helpers compose with `generate()`:

```js
import { digits, dot, generate, negate, wordChars } from 'regscope';

generate(digits());              // → '\\d'
generate(wordChars());           // → '\\w'
generate(negate(digits()));      // → '\\D'
generate(dot());                 // → '.'
```

**Returns:** [`CharSetNode`](./ast.md#charset)

**Throws:** never. `negate()` accepts any `CharSetNode` and does not mutate it.

---

## Option Types

### `AnalyzeOptions`

```ts
type AnalyzeOptions = {
  /**
   * Maximum allowed repetitions across the pattern. Omitted defaults to 25;
   * a supplied value must be a non-negative number. `Infinity` explicitly
   * disables the count check.
   */
  limit?: number;
  /**
   * True when the pattern is matched with the `i` flag. Character overlap is
   * then computed over the code points the engine folds together, so `a` and
   * `A` count as one matching domain. `inspect()` and `fix()` set it from the
   * pattern's flags; `analyze()` callers must pass it themselves.
   */
  ignoreCase?: boolean;
};
```

### `InspectOptions`

```ts
type InspectOptions = AnalyzeOptions & {
  /** RegExp flags for a string pattern; u and v select the syntax mode */
  flags?: string;
};
```

### `FixOptions`

```ts
type FixOptions = {
  /**
   * Maximum allowed repetitions across the pattern. Omitted defaults to 25;
   * a supplied value must be a non-negative number. `Infinity` explicitly
   * disables the count check.
   */
  limit?: number;
  /** RegExp flags for a string pattern and for the verification re-parse */
  flags?: string;
};
```

---

## Return Types

### `AnalysisResult`

```ts
type Severity = "none" | "low" | "high" | "critical";
type FindingCode = "nested-repetition" | "overlapping-alternatives"
  | "sequential-overlap" | "repetition-limit";
type Finding = {
  code: FindingCode;
  message: string;
  severity: Exclude<Severity, "none">;
  start: number | null;
  end: number | null;
  fragment: string | null;
};
type AnalysisError = {
  code: "invalid-syntax" | "invalid-options" | "too-complex" | "analysis-failed";
  message: string;
};
type AnalysisResult = {
  findings: Finding[];
  semanticChange: boolean;

  /** Human-readable explanations of issues found */
  reasons: string[];
  /** Maximum nesting depth of quantifiers */
  starHeight: number;
  /** Total number of quantifiers in the pattern */
  repCount: number;
  /** Whether alternation prefix overlap was detected */
  hasAlternationReDoS: boolean;
  /** Whether consecutive overlapping quantifiers were detected */
  hasSequentialOverlap: boolean;
  /** Whether the pattern is anchored with ^...$ */
  anchored: boolean;
  /** Whether the pattern ends with a static suffix that preceding quantifiers cannot match */
  hasStaticSuffix: boolean;
} & (
  | { status: "safe"; safe: true; error: null; severity: "none"; fix: null }
  | { status: "unsafe"; safe: false; error: null; severity: Exclude<Severity, "none">; fix: string | null }
  | { status: "error"; safe: false; error: AnalysisError; severity: "none"; fix: null }
);
```

Locations refer to the original source and use UTF-16 offsets with an exclusive end. Parsed nodes retain locations in memory. Hand-built or cloned nodes may have null locations. Reparse after editing a tree to refresh locations. `analyze()` omits suggestions and always returns `fix: null`. `inspect()` also checks whether a rewrite is available.

### `FixResult`

```ts
type FixResult = {
  /** Whether the regex is safe (the original if already safe, or the fixed version) */
  safe: boolean;
  /** The fixed regex string, or null if already safe or unfixable */
  fixed: string | null;
  /** The original regex string */
  original: string;
  /** False for the supported conservative transformations */
  semanticChange: boolean;
};
```
