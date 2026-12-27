# Supported Syntax

RegScope parses the JavaScript regular expression syntax described below, including Unicode sets and modifier groups. Which syntax is accepted depends on the pattern's mode: the default is unicode-unaware (Annex B), and the `u` and `v` flags select the unicode-aware grammars. See [Unsupported](#unsupported) for limitations.

## Syntax Modes

A pattern string is parsed in Annex B mode unless flags say otherwise:

```js
import { parse } from 'regscope';

parse('[a-z]');               // Annex B (unicode-unaware)
parse('[a-z]', 'u');          // unicode-aware
parse('[[a-z]--[ab]]', 'v');  // unicodeSets
```

`inspect()` and `fix()` take the flags from a `RegExp` input automatically, and accept a `flags` option for string patterns. Only `u` and `v` change the grammar; `i` affects case folding and `s` includes line terminators in dot matches. The analysis ignores `d`, `g`, `m` and `y`.

The mode changes what is a literal and what is syntax:

| Construct | Annex B | `u` | `v` |
| --- | --- | --- | --- |
| `]`, `{`, `}` unescaped | literal | error | error |
| Identity escapes for non-syntax characters outside a class (`\a`, `\-`, `\_`) | literal | error | error |
| Octal escapes and missing-group backreferences (`\1`, `\01`, `[\1]`) | octal or literal fallback | error | error |
| `\cX` without an ASCII letter | literal backslash, `c`, `X` | error | error |
| `\k<name>` when no named group exists | literal `k<name>` | error | error |
| `\u{...}` | the letter `u` plus a quantifier | code point | code point |
| `\p{...}` | the letter `p` plus literal braces | property | property |
| `\q{...}` inside a class | the letter `q` plus literal braces | error | string member |
| `--` and `&&` inside a class | literal characters | literal characters | set operators |
| Nested class `[[a]]` | a class containing `[` | error | nested class |

Inside a character class, `u` mode additionally allows the identity escape `\-`, and `v` mode allows `\-` plus the reserved punctuators `& ! # % , : ; < = > @ ~` and the backtick character. In `v` mode the unescaped characters `(`, `)`, `/`, `{`, `|`, and `}` are reserved, and a hyphen is only allowed as part of a range or an operator.

## Literal Characters

Any character that is not a metacharacter is treated as a literal. The following are metacharacters and must be escaped to be treated as literals:

```text
\ [ ] { } ( ) ^ $ . | ? * +
```

`]` and `}` are only literal in unicode-unaware patterns; in `u` and `v` mode they must be escaped.

## Character Classes `[...]`

| Pattern | Description |
| --- | --- |
| `[abc]` | Matches any character in the set |
| `[^abc]` | Negated set: matches any character NOT in the set |
| `[a-z]` | Range from `a` to `z` |
| `[\w\d\s]` | Predefined sets inside classes |
| `[\p{L}]` | Unicode property escapes inside classes (u/v mode) |
| `[\q{abc}]` | v-mode string literal: match "abc" as a unit |
| `[-a]` | Dash at start: literal hyphen (Annex B and u mode) |
| `[a-]` | Dash at end: literal hyphen (Annex B and u mode) |
| `[]` | Empty set: matches nothing |
| `[^]` | Negated empty set: matches any character |
| `[[a-z]--[ab]]` | v-mode subtraction: characters in a-z but not in [ab] |
| `[[a-z]&&[ab]]` | v-mode intersection: characters in both a-z and [ab] |
| `[\q{abc\|def}]` | v-mode string literal: match "abc" or "def" as a unit |

In v-mode the operands of `--` and `&&` must be single atoms: a character, an escape, a nested class, or a `\q{...}` string. A range is not an operand, so `[a-z&&[ab]]` is invalid and `[[a-z]&&[ab]]` is the correct form. Operators cannot be mixed: `[a--b&&c]` is invalid, and neither is a leading or trailing operator. Unescaped `(`, `)`, `/`, `{`, `|`, and `}`, plus any hyphen that is not part of a range or an operator, are also rejected inside a v-mode class.

A set-valued escape (`\d`, `\w`, `\s`, `\p{...}`, `\q{...}`, or a nested class) cannot be a range endpoint. In Annex B the class stays valid and the hyphen becomes a literal member, so `[\d-z]` is `\d`, `-`, or `z`. In `u` and `v` mode a set escape inside a range is a syntax error: `[\d-z]`, `[z-\d]`, and `[\d-\w]` are all rejected with `Invalid character class`. A trailing hyphen after a set is still valid in `u` mode (`[\d-]`) but not in `v` mode, where every hyphen must belong to a range or an operator.

## Predefined Character Sets

| Escape | Meaning | Equivalent |
| --- | --- | --- |
| `\d` | Digit | `[0-9]` |
| `\D` | Non-digit | `[^0-9]` |
| `\w` | Word character | `[_a-zA-Z0-9]` |
| `\W` | Non-word character | `[^_a-zA-Z0-9]` |
| `\s` | Whitespace | Tab, newline, space, etc. |
| `\S` | Non-whitespace | Everything else |
| `.` | Any character except line terminators | Negated line terminator set |

`.` follows the `s` (`dotAll`) flag: with `s` set on the pattern, or inside a `(?s:...)` group, `.` parses as a set that matches every character, and a `(?-s:...)` group restores the line-terminator exclusion.

## Character Escapes

| Escape | Code Point |
| --- | --- |
| `\0` | 0 (null) |
| `\t` | 9 (tab) |
| `\n` | 10 (line feed) |
| `\v` | 11 (vertical tab) |
| `\f` | 12 (form feed) |
| `\r` | 13 (carriage return) |
| `\cX` | Control character: code point of X modulo 32. X must be `A` to `Z` or `a` to `z`, or, inside a character class, `0` to `9` or `_`. Any other X makes the backslash and `c` literal characters, and X is read normally. Unicode-unaware only: with the `u` or `v` flag, X must be an ASCII letter |
| `\xHH` | 2-digit hex HH (0x00 to 0xFF) |
| `\uHHHH` | 4-digit hex (0x0000 to 0xFFFF) |
| `\u{H...}` | 1 to 6 digit hex in braces (0x0 to 0x10FFFF); requires the `u` or `v` flag |

## Unicode Property Escapes

| Pattern | Description |
| --- | --- |
| `\p{L}` | Any character with property L (letter) |
| `\P{N}` | Any character NOT with property N (number) |
| `\p{Script=Latin}` | Characters in the Latin script |

Property escapes require the `u` or `v` flag. Without it, `\p` is the identity escape for the letter `p`, so `\p{L}` matches the literal text `p{L}`.

The property expression is either a bare value or `key=value`. Bare values must be a General_Category value (`L`, `Letter`, `Lu`, `Uppercase_Letter`) or a binary property name (`Alphabetic`, `Emoji`, `XID_Start`), plus the ECMAScript-specific `Any`, `ASCII`, and `Assigned`. Keys are `gc` and `General_Category` for category values, and `sc`, `Script`, `scx`, and `Script_Extensions` for script values. Names are matched exactly, so `\p{script=Greek}` and `\p{GC=L}` are invalid.

Property names and values are checked against the host engine's Unicode data, including `Script` and `Script_Extensions` values. An unknown name such as `\p{Script=NotAScript}` is rejected instead of being reported as a valid pattern.

Escapes are not resolved inside a property name. `\p{\x43}` is the literal name `\x43`, which is not a valid property, so it is rejected; the engine behaves the same way.

## Quantifiers

| Quantifier | Min | Max | Description |
| --- | --- | --- | --- |
| `*` | 0 | ∞ | Zero or more |
| `+` | 1 | ∞ | One or more |
| `?` | 0 | 1 | Optional |
| `{n}` | n | n | Exactly n |
| `{n,}` | n | ∞ | n or more |
| `{n,m}` | n | m | Between n and m |

All quantifiers support lazy mode with the `?` suffix: `*?`, `+?`, `??`, `{n,m}?`.

In `u` and `v` mode an unescaped `{` must start a valid quantifier, so `a{` and `a{,2}` are syntax errors there and literal only in Annex B mode.

## Groups

| Pattern | Type |
| --- | --- |
| `(...)` | Capturing group |
| `(?:...)` | Non-capturing group |
| `(?=...)` | Positive lookahead |
| `(?!...)` | Negative lookahead |
| `(?<=...)` | Positive lookbehind |
| `(?<!...)` | Negative lookbehind |
| `(?<name>...)` | Named capturing group |
| `(?ims-ims:...)` | Modifier group |

A modifier group always carries its `:` and contents. The standalone form `(?i)` is not valid JavaScript, so it is rejected here as well.

Supported modifier flags: `i` (case-insensitive), `m` (multiline), `s` (dotAll), and their negations with `-`.

A group name must be a valid `RegExpIdentifierName`: it starts with `ID_Start`, `$`, or `_`, and continues with `ID_Continue`, `$`, U+200C, or U+200D. Non-ASCII names such as `(?<é>x)` and `(?<中文>x)` are therefore valid. A name may contain `\uHHHH` or `\u{H...}` escapes, which are resolved before the identifier check, so `(?<\u0061>x)` names the group `a`. Other escapes (`\xHH`, `\c`, `\n`) are not allowed in a name and are rejected, matching the engine.

## Assertions

| Pattern | Description |
| --- | --- |
| `^` | Start of string (or line in multiline mode) |
| `$` | End of string (or line in multiline mode) |
| `\b` | Word boundary |
| `\B` | Non-word boundary |

## Backreferences

| Pattern | Description |
| --- | --- |
| `\1` to `\9` | Numeric backreference to capturing group |
| `\k<name>` | Named backreference |

Numeric backreferences follow JavaScript semantics for legacy octal and backreference disambiguation: `\10` is a backreference to group 10 if 10 or more groups exist; otherwise it falls back to octal interpretation. In `u` and `v` mode there is no fallback: the digits must name an existing group.

In `u` and `v` mode `\k<name>` must reference an existing named group, and the name must satisfy the same identifier grammar as a capture group name. In Annex B mode a pattern with no named groups treats `\k<name>` as literal source text and never inspects the name, so `\k<1>` matches the characters `k<1>` and `\k<\u0061>` matches the nine characters `k<\u0061>`. Once the pattern defines any named group, the name must be valid in every mode.

## Disjunction

`|` separates alternatives. `/foo|bar/` matches either `foo` or `bar`.

## Octal Escapes

| Pattern | Value |
| --- | --- |
| `\0` | Null character |
| `\01` to `\377` | Octal value (1 to 255), following JavaScript legacy octal rules |

Legacy octal escapes are also recognized inside character classes. A three-digit escape is only formed when its value stays at or below `\377`; digits past that limit are literal characters, so `\400` is `\40` followed by `0`. Octal escapes exist only in Annex B mode; in `u` and `v` mode `\0` may not be followed by a digit and other digits must form a backreference.

## Unsupported

The following are outside the scope of this library:

- **Flag semantics other than the syntax mode**: The analyzer does not simulate match iteration or multiline anchor behavior.
- **Unicode property expansion**: `\p{L}` stores the property name as a string; expanding it to actual character ranges requires embedding the entire Unicode character database.
- **Duplicate named groups across alternatives**: JavaScript permits the same capture name in separate disjunction alternatives, but the AST currently resolves each name to one numeric backreference index and rejects these patterns.
- **Pattern matching**: This library parses and analyzes patterns; use `RegExp.prototype.exec()` and `.test()` for matching.
