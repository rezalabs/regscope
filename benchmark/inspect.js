import { performance } from "node:perf_hooks";
import { inspect } from "../dist/index.js";

// Measure analysis only. No candidate pattern runs against subject data.
const samples = [
	["validator", "^(?:\\d{3}){2}$"],
	["nested", "^(\\w+\\s?)*$"],
	["alternatives", "^(?:a|aa|aaa)+$"],
	["sequential", ".*?A.*?B.*?C"],
	["long literal", "a".repeat(1000)],
];
console.log(process.version, process.platform, process.arch);
for (const [label, pattern] of samples) {
	for (let n = 0; n < 100; n++) inspect(pattern);
	const times = [];
	for (let round = 0; round < 7; round++) {
		const start = performance.now();
		for (let n = 0; n < 500; n++) inspect(pattern);
		times.push(((performance.now() - start) * 1000) / 500);
	}
	times.sort((a, b) => a - b);
	console.log(label, times[3].toFixed(2), "µs/inspect (median)");
}
