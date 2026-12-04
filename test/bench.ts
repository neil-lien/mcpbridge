/**
 * Measure conversion cost for a real specification.
 *
 *   npm run bench -- path/to/openapi.json
 *   npm run bench -- path/to/openapi.json --include "repos_"
 *
 * Reports parse time, tool count, and the size of the `tools/list` payload,
 * because that payload is what every client pays for in context tokens.
 */
import { readFile } from 'node:fs/promises';
import { buildTools, parseSpec } from '../src/openapi.js';

const file = process.argv[2];
if (!file) {
  console.error('usage: npm run bench -- <openapi.json> [--include <regex>]');
  process.exit(1);
}

const includeAt = process.argv.indexOf('--include');
const include = includeAt > 0 ? new RegExp(process.argv[includeAt + 1] ?? '') : undefined;

const text = await readFile(file, 'utf8');
const started = performance.now();
const spec = parseSpec(text);
const parsedAt = performance.now();
const { tools, skipped } = buildTools(spec, { include });
const builtAt = performance.now();

const sizes = tools
  .map((tool) => ({
    name: tool.name,
    bytes: JSON.stringify({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }).length,
  }))
  .sort((a, b) => b.bytes - a.bytes);

const payload = tools.reduce((sum, tool) => {
  return sum + JSON.stringify({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }).length;
}, 0);

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;
const tokens = (bytes: number) => Math.round(bytes / 3.6); // rough chars->tokens

console.log(`spec          ${file}`);
console.log(`openapi       ${spec.openapi ?? '(none)'}`);
console.log(`parse         ${(parsedAt - started).toFixed(0)} ms`);
console.log(`build tools   ${(builtAt - parsedAt).toFixed(0)} ms`);
console.log(`tools         ${tools.length}${skipped.length ? ` (skipped ${skipped.length})` : ''}`);
console.log(`payload       ${kb(payload)}  ≈ ${tokens(payload).toLocaleString()} tokens`);
if (sizes.length) {
  console.log(`median tool   ${kb(sizes[Math.floor(sizes.length / 2)]?.bytes ?? 0)}`);
  console.log(`largest tool  ${kb(sizes[0]?.bytes ?? 0)}  ${sizes[0]?.name}`);
  console.log('\ntop 5 by size:');
  for (const entry of sizes.slice(0, 5)) {
    console.log(`  ${kb(entry.bytes).padStart(9)}  ${entry.name}`);
  }
}
