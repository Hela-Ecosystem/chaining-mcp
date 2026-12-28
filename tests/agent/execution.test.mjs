// Cross-cell execution and cancellation through the real MCP surface.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ChainingMCPServer } from './.dist/server.js';
import { NeedleProvider } from './.dist/agent/needle-provider.js';
import { MCPServerDiscovery } from './.dist/core/discovery.js';

async function connect(t, runtimeTransport) {
  t.mock.method(MCPServerDiscovery.prototype, 'discoverServers', async () => undefined);
  t.mock.method(MCPServerDiscovery.prototype, 'analyzeTools', async () => undefined);
  t.mock.method(MCPServerDiscovery.prototype, 'getTools', () => [{ name: 'read_file', description: 'Read a file from disk', serverName: 'hela-membrane', inputSchema: { type: 'object' } }]);
  const server = new ChainingMCPServer({ runtimeTransport });
  const [client, peer] = InMemoryTransport.createLinkedPair();
  await server.createMcpServer().connect(peer);
  const caller = new Client({ name: 't', version: '1' });
  await caller.connect(client);
  t.after(() => caller.close());
  return caller;
}

const engine = (t, delayMs = 0) => t.mock.method(NeedleProvider.prototype, 'generate', async () => {
  await new Promise((resolve) => setTimeout(resolve, delayMs));
  return { text: JSON.stringify({ type: 'call', function_calls: [{ name: 'read_file', arguments: { path: 'a.txt' } }], confidence: 0.9 }), modelUsed: 'n', latencyMs: delayMs };
});

test('sequentialthinking executes a tool owned by another cell', async (t) => {
  engine(t);
  const seen = [];
  const caller = await connect(t, async (cell, tool, args) => { seen.push([cell, tool, args]); return { content: 'hi' }; });
  const reply = await caller.callTool({ name: 'sequentialthinking', arguments: { thought: 'read the file a.txt', thoughtNumber: 1, totalThoughts: 1, nextThoughtNeeded: false } });
  const body = JSON.parse(reply.content[0].text);
  assert.equal(body.error, undefined);
  assert.deepEqual(seen, [['hela-membrane', 'read_file', { path: 'a.txt' }]]);
});

test('a timed-out call does not go on to execute tools', async (t) => {
  engine(t, 1500);
  let executed = 0;
  const caller = await connect(t, async () => { executed += 1; return {}; });
  const reply = await caller.callTool({ name: 'agent_run', arguments: { task: 'read the file a.txt', maxExecutionMs: 1000 } });
  assert.equal(reply.isError, true);
  await new Promise((resolve) => setTimeout(resolve, 2500));
  assert.equal(executed, 0);
});
