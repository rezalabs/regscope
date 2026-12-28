# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.0.1] - 2026-12-28

### Fixed

- Parse modifier groups such as `(?i:...)` on Node.js 22, whose engine does not support the syntax.

## [1.0.0] - 2026-12-28

### Added

- Install the typed ES module and CLI from the Git tag `v1.0.0`.
- Parse and regenerate JavaScript regular expressions, including Unicode sets.
- Report overlapping repetitions and alternatives with severity, stable rule codes and source locations.
- Distinguish syntax, options and analysis errors from risk findings.
- Request conservative rewrites for supported greedy patterns.
- Analyze batches with configurable thresholds, explanations, JSON Lines and SARIF output.
