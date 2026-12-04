/**
 * tools/list pagination. Real specifications are large — GitHub's REST OpenAPI
 * produces 1196 tools / ~1.9 MB of JSON — so listing must page. This exercises
 * the pages directly over an in-memory transport (no HTTP, no OAuth).
 *
 * Run with: npm run test:pagination
 */
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ListToolsResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createMcpServer } from '../src/server.js';
import type { ToolSpec } from '../src/types.js';

let passed = 0;
let failed = 0;
function check(name: string, cond: boolean, detail?: unknown): void {
  if (cond) {
    passed += 1;
    console.log(`  PASS  ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`);
  }
}

function syntheticTools(count: number): ToolSpec[] {
  return Array.from({ length: count }, (_, i) => ({
    name: `op_${i}`,
    description: `Operation ${i}`,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    destructive: false,
    execute: async () => ({ index: i }),
  }));
}

async function connect(tools: ToolSpec[], pageSize: number | undefined) {
  const server = createMcpServer(
    tools,
    { upstreamBaseUrl: '', credentialHeader: 'Authorization' },
    { name: 'MCPBridge', version: '0.0.0', pageSize },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'pagination-test', version: '0.0.0' });
  await client.connect(clientTransport);
  return client;
}

const listPage = (client: Client, cursor?: string) =>
  client.request({ method: 'tools/list', params: cursor ? { cursor } : {} }, ListToolsResultSchema);

async function main(): Promise<void> {
  const total = 250;
  const tools = syntheticTools(total);

  console.log('\n-- paged (pageSize 100) --');
  const paged = await connect(tools, 100);

  const first = await listPage(paged);
  check('first page returns 100 tools', first.tools.length === 100, first.tools.length);
  check('first page has a cursor', first.nextCursor === '100', first.nextCursor);
  check('first tool is op_0', first.tools[0]?.name === 'op_0', first.tools[0]?.name);

  const second = await listPage(paged, first.nextCursor);
  check('second page returns 100 tools', second.tools.length === 100, second.tools.length);
  check('second page continues at op_100', second.tools[0]?.name === 'op_100', second.tools[0]?.name);
  check('second page has a cursor', second.nextCursor === '200', second.nextCursor);

  const third = await listPage(paged, second.nextCursor);
  check('last page returns the remainder', third.tools.length === 50, third.tools.length);
  check('last page ends at op_249', third.tools.at(-1)?.name === 'op_249', third.tools.at(-1)?.name);
  check('last page has no cursor', third.nextCursor === undefined, third.nextCursor);

  // The reference TypeScript client issues a single tools/list and does not
  // follow nextCursor, so paging is opt-in: with it on, such a client sees
  // only the first page. This is why --page-size defaults to 0 (all tools).
  const singleRequest = await paged.listTools();
  check(
    'single-request client sees only one page',
    singleRequest.tools.length === 100,
    singleRequest.tools.length,
  );

  for (const [label, cursor] of [['garbage', 'abc'], ['past the end', '900']] as const) {
    let message = '';
    try {
      await listPage(paged, cursor);
    } catch (err) {
      message = (err as Error).message;
    }
    check(`${label} cursor is rejected`, /cursor/i.test(message), message || '(no error)');
  }

  console.log('\n-- unpaged (pageSize 0) --');
  const unpaged = await connect(tools, 0);
  const all = await listPage(unpaged);
  check('pageSize 0 returns everything', all.tools.length === total, all.tools.length);
  check('pageSize 0 has no cursor', all.nextCursor === undefined, all.nextCursor);

  console.log(`\n${passed} passed, ${failed} failed\n`);
  assert.equal(failed, 0);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exitCode = 1;
});
