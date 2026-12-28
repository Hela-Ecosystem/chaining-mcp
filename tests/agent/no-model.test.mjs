// Mitosis without Needle (and without an LLM key) must stay useful and honest.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NeedleProvider, needleConfigFromEnv, compactToolForNeedle } from './.dist/agent/needle-provider.js';
import { planLexically, planTask, agentRun, agentStep, shortlistTools } from './.dist/agent/agent.js';
import { isTaskSettled } from './.dist/agent/task-intents.js';
import { rankToolsForTask } from './.dist/agent/capability-graph.js';
import { AgentStateManager } from './.dist/agent/state.js';
import { isAgentEnabled } from './.dist/agent/diagnostics.js';

const tool = (name, description, server = 'hela-membrane') => ({ name, description, server });
const CATALOG = [
  tool('read_file', 'Read a file from disk'),
  tool('write_file', 'Write content to a file'),
  tool('list_directory', 'List entries in a directory'),
  tool('search_in_files', 'Search text inside files'),
  tool('execute_command', 'Execute a shell command', 'hela-nucleus'),
  tool('get_current_time', 'Get current time in a timezone', 'hela-mitosis'),
  tool('google_search', 'Search the web', 'hela-enzyme'),
  tool('fact_checker', 'Check a claim against search results and usage data', 'hela-enzyme'),
];
const dead = (name) => ({
  metadata: () => ({ name, kind: 'local', model: 'none', capabilities: [] }),
  health: async () => ({ ok: false, detail: `${name} down` }),
  generate: async () => { throw new Error(`${name} down`); },
});

describe('no model available', () => {
  for (const [task, expected] of [
    ['read the file package.json', ['hela_membrane_read_file']],
    ['baca file package.json', ['hela_membrane_read_file']],
    ['cek penggunaan disk', ['hela_nucleus_execute_command']],
    ['tampilkan isi folder /tmp', ['hela_membrane_list_directory']],
    ['jam berapa sekarang di Tokyo', ['hela_mitosis_get_current_time']],
    ['search the web for release notes then write them to notes.txt', ['hela_enzyme_google_search', 'hela_membrane_write_file']],
  ]) {
    test(`lexical plan: ${task}`, async () => {
      const plan = await planTask(task, '', undefined, { primary: dead('needle'), escalation: dead('llm') }, CATALOG);
      assert.equal(plan.source, 'lexical');
      assert.deepEqual(plan.steps.map((s) => s.tool), expected);
      assert.match(plan.plannerError, /needle down.*llm down/);
      assert.ok(plan.steps.every((s) => s.args === undefined));
    });
  }

  test('a forbidden action is never suggested', () => {
    const catalog = [...CATALOG, tool('delete_file', 'Delete a file')];
    for (const task of ['read a.txt but do not delete any file', 'baca file a.txt, jangan hapus file', "read a.txt. Don't delete the file."]) {
      assert.deepEqual(planLexically(task, catalog).steps.map((s) => s.tool), ['hela_membrane_read_file'], task);
    }
  });

  test('a task no tool clearly serves still fails honestly', () => {
    assert.equal(planLexically('ponder the meaning of life', CATALOG).steps.length, 0);
  });

  test('sequentialthinking keeps one session open across thoughts', async () => {
    const state = new AgentStateManager();
    const step = (observation, sessionId) => agentStep({
      task: 'think about it', observation, sessionId, tools: CATALOG, state,
      providers: { primary: dead('needle'), escalation: dead('llm') },
    });
    const first = await step('first thought');
    const second = await step('second thought', first.sessionId);
    assert.equal(second.handoff, true);
    assert.equal(second.sessionId, first.sessionId);
    assert.ok(second.stats.events > first.stats.events);
  });
});

describe('needle provider resilience', () => {
  const config = (over) => ({ ...needleConfigFromEnv(), enabled: true, timeoutMs: 3000, toolIndexPath: undefined, ...over });

  test('a non-executable engine rejects instead of crashing the process', { skip: process.platform === 'win32' }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'needle-noexec-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const engine = join(dir, 'engine');
    writeFileSync(engine, 'x');
    chmodSync(engine, 0o644);
    await assert.rejects(new NeedleProvider(config({ enginePath: engine })).generate({ prompt: 'hi', tools: [] }), /failed to start.*EACCES/);
  });

  test('disabled means never spawned', async () => {
    await assert.rejects(new NeedleProvider(config({ enabled: false })).generate({ prompt: 'hi', tools: [] }), /disabled/);
  });

  test('enablement detects the default gen-3 engine name', (t) => {
    const saved = { ...process.env };
    t.after(() => { process.env = saved; });
    delete process.env.NEEDLE_ENGINE_PATH;
    delete process.env.MITOSIS_AGENT_ENABLED;
    delete process.env.NEEDLE_GENERATION;
    const cwd = process.cwd();
    const dir = mkdtempSync(join(tmpdir(), 'needle-gen3-'));
    t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }); });
    process.chdir(dir);
    assert.equal(isAgentEnabled(), false);
    mkdirSync('assets/needle', { recursive: true });
    writeFileSync('assets/needle/needle3', 'x');
    assert.equal(isAgentEnabled(), true);
  });
});

describe('agent loop with a hesitant engine', () => {
  const engine = (name, args, confidence) => Object.assign(new NeedleProvider(needleConfigFromEnv()), {
    health: async () => ({ ok: true }),
    resetConversation: async () => undefined,
    generate: async () => ({ text: JSON.stringify({ type: 'call', function_calls: [{ name, arguments: args }], confidence }), modelUsed: 'n', latencyMs: 1 }),
  });
  const run = (task, primary, calls) => agentRun({
    task, toolSchemas: CATALOG, providers: { primary, escalation: dead('llm') },
    executor: { executeTool: async (name) => { calls.push(name); return { content: 'ok' }; } },
  });

  test('completes after the one call a single-intent task needs', async () => {
    const calls = [];
    const out = await run('what time is it in Tokyo', engine('get_current_time', { timezone: 'Asia/Tokyo' }, 0.24), calls);
    assert.equal(out.decision.action, 'complete');
    assert.deepEqual(calls, ['get_current_time']);
    assert.equal(out.results[0].tool, 'get_current_time');
  });

  test('a low-confidence write is not corroborated by the lexicon', async () => {
    const calls = [];
    await run('write hi to notes.txt', engine('write_file', { path: 'notes.txt' }, 0.24), calls).catch(() => undefined);
    assert.deepEqual(calls, []);
  });

  test('a low-confidence read with an invented argument does not run', async () => {
    const calls = [];
    await run('read the file package.json', engine('read_file', { path: '/etc/shadow' }, 0.24), calls).catch(() => undefined);
    assert.deepEqual(calls, []);
  });

  test('destructive and shell calls need their stricter family threshold', async () => {
    for (const [name, args, confidence] of [['delete_file', { path: 'a.txt' }, 0.7], ['execute_command', { command: 'ls' }, 0.65]]) {
      const calls = [];
      await run(`${name} a.txt ls`, engine(name, args, confidence), calls).catch(() => undefined);
      assert.deepEqual(calls, [], name);
    }
  });

  test('a known intent declares only that tool, and a forbidden one never', () => {
    const catalog = [...CATALOG, tool('delete_file', 'Delete a file')];
    assert.deepEqual(shortlistTools(catalog, 'read the file a.txt, do not delete the file').map((t) => t.name), ['read_file']);
  });

  test('lists, quantifiers and unknown clauses are never settled early', () => {
    for (const task of ['read the file a.txt, b.txt', 'read all files in src', 'read the file a.txt and then summarize it']) {
      assert.equal(isTaskSettled(task, [{ tool: 'read_file', args: {} }]), false, task);
    }
  });
});

describe('needle input shaping', () => {
  test('keeps one sentence and only the required parameters', () => {
    const compact = compactToolForNeedle({
      name: 'read_file',
      description: 'Read a file. Supports many encodings and streaming.',
      schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, encoding: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
    });
    assert.equal(compact.description, 'Read a file.');
    assert.deepEqual(Object.keys(compact.parameters.properties), ['path']);
  });

  test('common words cannot outrank the intended tool', () => {
    assert.equal(rankToolsForTask(CATALOG, 'check disk usage')[0].name, 'execute_command');
  });

  test('a compound task keeps a candidate for every clause', () => {
    const noise = Array.from({ length: 40 }, (_, i) => tool(`file_report_${i}`, 'file report'));
    const names = shortlistTools([...noise, ...CATALOG], 'read the file a.txt and then search the web for it').map((t) => t.name);
    assert.ok(names.length <= 8 && names.includes('read_file') && names.includes('google_search'), names.join());
  });
});
