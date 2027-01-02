// The capability policy holds on every route to a tool, on the tool that really runs.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ChainingMCPServer } from './.dist/server.js';
import { MCPServerDiscovery } from './.dist/core/discovery.js';
import { NeedleProvider } from './.dist/agent/needle-provider.js';
import { WorkflowOrchestrator } from './.dist/managers/workflow-orchestrator.js';
import { RunStore } from './.dist/agent/run-store.js';
import { runAgentWorkflow } from './.dist/agent/workflow.js';
import { autoExecutionBlocker } from './.dist/agent/execution-guard.js';
import { POLICY_PROFILES, checkCapability, resolveProfile } from './.dist/agent/capability-policy.js';
import { checkDispatch, reviewedRisk } from './.dist/agent/tool-risk.js';
import { allTools } from './.dist/tools/tool-registry.js';

const constrained = POLICY_PROFILES.constrained;

function withEnv(t, values) {
  const saved = { ...process.env };
  t.after(() => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
  });
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

const contract = (risk, extra = {}) => ({
  capability: 'x', operation: 'x', risk, idempotent: false, openWorld: false, requiresApproval: false,
  timeoutMs: 1, sideEffects: [], secretsExposure: 'none', provenanceRequired: false, ...extra,
});

describe('profiles', () => {
  test('unset is full access, a wrong name is an error', (t) => {
    withEnv(t, { HELA_POLICY_PROFILE: undefined });
    assert.equal(resolveProfile().name, 'full-access');
    process.env.HELA_POLICY_PROFILE = '   ';
    assert.equal(resolveProfile().name, 'full-access');
    process.env.HELA_POLICY_PROFILE = ' constrained ';
    assert.equal(resolveProfile().name, 'constrained');
    for (const name of ['constraned', 'constructor', '__proto__', 'toString', 'Constrained']) {
      assert.throws(() => resolveProfile(name), /Unknown policy profile/, name);
      process.env.HELA_POLICY_PROFILE = name;
      assert.throws(() => resolveProfile(), /Unknown policy profile/, name);
      assert.throws(() => new ChainingMCPServer(), /Unknown policy profile/, name);
    }
  });

  test('a mutation that needs approval is refused under every profile', () => {
    for (const profile of Object.values(POLICY_PROFILES)) {
      assert.equal(checkCapability(contract('write', { requiresApproval: true }), profile).allowed, false);
      assert.equal(checkCapability(contract('write'), profile).allowed, true);
    }
  });
});

describe('reviewed risk table', () => {
  test('constrained allows reads, refuses destructive, privileged, multi-action and unknown tools', () => {
    for (const [cell, tool] of [['hela-membrane', 'read_file'], ['membrane', 'read_file'], ['hela-genome', 'search_nodes'], ['hela-mitosis', 'get_current_time']]) {
      assert.equal(checkDispatch(cell, tool, constrained).allowed, true, tool);
    }
    for (const [cell, tool] of [['hela-membrane', 'delete_file'], ['hela-nucleus', 'execute_command'], ['hela-genome', 'cache'], ['hela-genome', 'obsidian_vault'],
      ['hela-genome', 'harness_sessions'], ['hela-enzyme', 'read_file'], ['other', 'read_file'], ['hela-membrane', 'constructor'], ['__proto__', 'toString']]) {
      assert.equal(checkDispatch(cell, tool, constrained).allowed, false, `${cell}/${tool}`);
      assert.equal(checkDispatch(cell, tool, POLICY_PROFILES['full-access']).allowed, true, `${cell}/${tool}`);
    }
  });

  test('every local tool that a workflow can call is reviewed', () => {
    const missing = allTools.map((tool) => tool.name)
      .filter((name) => !['workflow_orchestrator', 'agent_run'].includes(name) && !reviewedRisk('hela-mitosis', name));
    assert.deepEqual(missing, []);
  });
});

function orchestrator(profile = constrained) {
  const calls = [];
  const o = new WorkflowOrchestrator(profile);
  o.setTransport(async (server, tool, params) => { calls.push([server, tool, params]); return { ok: true }; });
  return { o, calls };
}
const step = (id, toolName, serverName, extra = {}) => ({ id, toolName, serverName, parameters: {}, ...extra });
const flow = (workflowId, steps) => ({ workflowId, name: workflowId, steps, failFast: false });

describe('dispatch', () => {
  test('executeTool: a caller contract cannot lower the risk but can raise it', async () => {
    const { o, calls } = orchestrator();
    await assert.rejects(o.executeTool('delete_file', {}, { serverName: 'hela-membrane', contract: contract('read') }), /policy denied/);
    await assert.rejects(o.executeTool('read_file', {}, { serverName: 'hela-membrane', contract: contract('destructive') }), /policy denied/);
    await o.executeTool('read_file', {}, { serverName: 'hela-membrane' });
    assert.deepEqual(calls.map(([, tool]) => tool), ['read_file']);
  });

  test('workflow steps are refused once, without retries', async () => {
    const { o, calls } = orchestrator();
    const result = await o.executeWorkflow(flow('w1', [
      step('a', 'execute_command', 'hela-nucleus', { retryOnFailure: true, maxRetries: 3 }),
      step('b', 'read_file', 'hela-membrane'),
    ]));
    const [a, b] = result.steps;
    assert.match(a.error, /policy denied/);
    assert.equal(a.retryCount, 0);
    assert.equal(b.status, 'completed');
    assert.deepEqual(calls.map(([, tool]) => tool), ['read_file']);
  });

  test('a resumed run is checked again', async (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'mitosis-policy-'));
    const store = new RunStore(path.join(dir, 'runs.db'));
    t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
    const workflow = flow('w2', [step('a', 'delete_file', 'hela-membrane')]);
    const first = orchestrator(POLICY_PROFILES['full-access']);
    first.o.setTransport(async () => { throw new Error('offline'); });
    await first.o.executeWorkflow(workflow, undefined, { runStore: store });
    const second = orchestrator();
    const resumed = await second.o.executeWorkflow(workflow, undefined, { runStore: store, resume: true, retryUnknown: true });
    assert.match(resumed.steps[0].error, /policy denied/);
    assert.deepEqual(second.calls, []);
  });

  test('full access dispatches known and unknown tools', async () => {
    const { o, calls } = orchestrator(POLICY_PROFILES['full-access']);
    await o.executeTool('delete_file', {}, { serverName: 'hela-membrane' });
    await o.executeTool('anything', {}, { serverName: 'custom' });
    assert.equal(calls.length, 2);
  });
});

describe('through the MCP server', () => {
  const connect = async (t, profile, catalog) => {
    withEnv(t, { HELA_POLICY_PROFILE: profile, HELA_AGENT_ALLOW_WRITES: 'true', MITOSIS_EXTERNAL_ORCHESTRATOR: undefined, MITOSIS_AGENT_ENABLED: 'true' });
    t.mock.method(MCPServerDiscovery.prototype, 'discoverServers', async () => undefined);
    t.mock.method(MCPServerDiscovery.prototype, 'analyzeTools', async () => undefined);
    t.mock.method(MCPServerDiscovery.prototype, 'getTools', () => catalog);
    const calls = [];
    const server = new ChainingMCPServer({ runtimeTransport: async (cell, tool) => { calls.push([cell, tool]); return { ok: true }; } });
    const [client, peer] = InMemoryTransport.createLinkedPair();
    await server.createMcpServer().connect(peer);
    const caller = new Client({ name: 't', version: '1' });
    await caller.connect(client);
    t.after(async () => { await caller.close(); await server.stop(); });
    return { calls, call: async (name, args) => (await caller.callTool({ name, arguments: args })).content[0].text };
  };
  const entry = (name, serverName) => ({ name, serverName, description: 'Delete a file', inputSchema: { type: 'object' } });
  const engine = (t) => t.mock.method(NeedleProvider.prototype, 'generate', async () => ({
    text: JSON.stringify({ type: 'call', function_calls: [{ name: 'delete_file', arguments: { path: 'a.txt' } }], confidence: 0.99 }), modelUsed: 'n', latencyMs: 1,
  }));

  test('aliases resolve before the check', async (t) => {
    const { calls, call } = await connect(t, 'constrained', [entry('delete_file', 'hela-membrane')]);
    const steps = [['hela-membrane', 'delete_file'], ['hela-membrane', 'hela_membrane_delete_file'], ['local', 'delete_file'],
      ['local', 'hela_membrane_delete_file'], ['membrane', 'delete_file'], ['local', 'read_file']]
      .map(([serverName, toolName], index) => step(`s${index}`, toolName, serverName));
    const text = await call('workflow_orchestrator', { ...flow('alias', steps), failFast: false });
    assert.deepEqual(calls, []);
    assert.ok(text.includes('policy denied'), text);

    const clock = JSON.parse(await call('workflow_orchestrator', flow('clock', [
      step('t', 'hela_mitosis_get_current_time', 'mitosis', { parameters: { timezone: 'UTC' } })])));
    assert.equal(clock.status, 'completed', JSON.stringify(clock));
  });

  for (const [profile, expected] of [['constrained', []], ['full-access', [['hela-membrane', 'delete_file']]]]) {
    test(`sequentialthinking under ${profile}`, async (t) => {
      engine(t);
      const { calls, call } = await connect(t, profile, [entry('delete_file', 'hela-membrane')]);
      const text = await call('sequentialthinking', { thought: 'delete the file a.txt', thoughtNumber: 1, totalThoughts: 1, nextThoughtNeeded: false });
      assert.deepEqual(calls, expected, text);
      if (!expected.length) assert.match(text, /policy denied/);
    });
  }

  test('agent_run records the real profile and is refused', async (t) => {
    engine(t);
    const { o, calls } = orchestrator();
    const seen = [];
    const execute = o.executeTool.bind(o);
    o.executeTool = (tool, args, opts) => { seen.push(opts.run?.policy_profile); return execute(tool, args, { ...opts, serverName: 'hela-membrane' }); };
    const primary = { health: async () => ({ ok: true }), resetConversation: async () => undefined, generate: new NeedleProvider().generate };
    // The engine keeps asking for the refused call, so the loop stops at its limit.
    await assert.rejects(runAgentWorkflow({ task: 'delete the file a.txt', orchestrator: o, toolSchemas: [entry('delete_file')], providers: { primary }, limits: { maxIterations: 2 } }), /iteration limit/);
    assert.ok(seen.length > 0);
    assert.ok(seen.every((name) => name === 'constrained'), String(seen));
    assert.deepEqual(calls, []);
  });
});

describe('grounding of unattended writes', () => {
  const allowed = (task, args, tool = 'delete_file') => autoExecutionBlocker(task, tool, args) === undefined;
  test('only an exact, separate mention of the value counts', (t) => {
    withEnv(t, { HELA_AGENT_ALLOW_WRITES: 'true' });
    for (const [task, args] of [
      ['delete /srv/app/old.log', { path: '/srv/app/old.log' }],
      ['delete /srv/app/old.log.', { path: '/srv/app/old.log' }],
      ['delete "my file.txt" now', { path: 'my file.txt' }],
      ['delete a.txt and b.txt', { paths: ['a.txt', 'b.txt'] }],
      ['delete folder build recursive', { path: 'build', recursive: true }],
    ]) assert.ok(allowed(task, args), task);
    for (const [task, args] of [
      ['delete /srv/app/old.log', { path: '/srv/app' }],
      ['delete /srv/app/old.log', { path: '/srv' }],
      ['delete /srv/app/old.log', { path: 'old.log' }],
      ['delete /srv/application', { path: '/srv/app' }],
      ['delete /srv/App', { path: '/srv/app' }],
      ['delete a.txt', { path: '' }],
      ['delete a.txt', { path: ' ' }],
      ['delete a.txt', { paths: ['a.txt', 'b.txt'] }],
      ['delete a.txt', { target: { path: ['.'] } }],
      ['delete logs/../../etc', { path: 'logs/../../etc' }],
      ['delete "my file.txt"', { path: 'my' }],
      ['delete build', { path: 'build', recursive: true }],
      ['do not delete a.txt', { path: 'a.txt' }],
      ['delete a.txt?', { path: 'a.txt' }],
    ]) assert.ok(!allowed(task, args), `${task} ${JSON.stringify(args)}`);
  });

  test('a command must be quoted or end the task', (t) => {
    withEnv(t, { HELA_AGENT_ALLOW_WRITES: 'true' });
    assert.ok(allowed('run df -h', { command: 'df -h' }, 'execute_command'));
    assert.ok(allowed('run "df -h" on the host', { command: 'df -h' }, 'execute_command'));
    assert.ok(!allowed('run rm -rf /tmp/a but keep /tmp/b', { command: 'rm -rf /tmp/a' }, 'execute_command'));
    assert.ok(!allowed('run rm -rf /tmp/a/b', { command: 'rm -rf /tmp/a' }, 'execute_command'));
  });
});
