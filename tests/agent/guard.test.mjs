// Unattended execution observes only; nothing that changes state runs on a model's say-so.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { autoExecutionBlocker } from './.dist/agent/execution-guard.js';
import { agentRun, planTask } from './.dist/agent/agent.js';
import { OpenRouterProvider } from './.dist/agent/openrouter-provider.js';
import { advertisedTools } from './.dist/tools/tool-registry.js';
import { stripNegated, isTaskSettled, intentTools } from './.dist/agent/task-intents.js';
import { toolResultError } from './.dist/agent/execution-result.js';
import { NeedleProvider, needleConfigFromEnv } from './.dist/agent/needle-provider.js';

const withWrites = (t, value) => {
  const saved = process.env.HELA_AGENT_ALLOW_WRITES;
  t.after(() => { if (saved === undefined) delete process.env.HELA_AGENT_ALLOW_WRITES; else process.env.HELA_AGENT_ALLOW_WRITES = saved; });
  if (value === undefined) delete process.env.HELA_AGENT_ALLOW_WRITES; else process.env.HELA_AGENT_ALLOW_WRITES = value;
};

describe('execution guard', () => {
  test('only observing tools run by default', (t) => {
    withWrites(t);
    assert.equal(autoExecutionBlocker('read a.txt', 'read_file', { path: 'a.txt' }), undefined);
    for (const tool of ['delete_file', 'write_file', 'execute_command', 'browser_click', 'hela_membrane_delete_file', 'some_new_tool']) {
      assert.match(autoExecutionBlocker('delete the file a.txt', tool, { path: 'a.txt' }), /^not run/, tool);
    }
  });

  test('opting in still refuses negated tasks, questions and invented arguments', (t) => {
    withWrites(t, 'true');
    assert.equal(autoExecutionBlocker('delete the file a.txt', 'delete_file', { path: 'a.txt' }), undefined);
    for (const [task, path] of [['do not delete a.txt', 'a.txt'], ['dont delete a.txt', 'a.txt'], ['how do I delete the file a.txt?', 'a.txt'],
      ['jangan pernah hapus file a.txt', 'a.txt'], ['remove the unused imports from app.py', '/srv/app.py']]) {
      assert.match(autoExecutionBlocker(task, 'delete_file', { path }), /^not run/, task);
    }
  });

  test('a blocked call is proposed, never executed', async (t) => {
    withWrites(t);
    const primary = Object.assign(new NeedleProvider(needleConfigFromEnv()), {
      health: async () => ({ ok: true }), resetConversation: async () => undefined,
      generate: async () => ({ text: JSON.stringify({ type: 'call', function_calls: [{ name: 'delete_file', arguments: { path: 'a.txt' } }], confidence: 0.99 }), modelUsed: 'n', latencyMs: 1 }),
    });
    let executed = 0;
    const out = await agentRun({
      task: 'delete the file a.txt', toolSchemas: [{ name: 'delete_file' }], providers: { primary },
      executor: { executeTool: async () => { executed += 1; return {}; } }, blocker: autoExecutionBlocker,
    });
    assert.equal(executed, 0);
    assert.equal(out.handoff, true);
    assert.match(out.decision.reason, /delete_file.*a\.txt/);
  });
});

describe('switches', () => {
  test('AGENT_ESCALATION_ENABLED=false keeps the planning prompt on the machine', async (t) => {
    const saved = process.env.AGENT_ESCALATION_ENABLED;
    t.after(() => { if (saved === undefined) delete process.env.AGENT_ESCALATION_ENABLED; else process.env.AGENT_ESCALATION_ENABLED = saved; });
    process.env.AGENT_ESCALATION_ENABLED = 'false';
    const remote = t.mock.method(OpenRouterProvider.prototype, 'generate', async () => { throw new Error('must not be called'); });
    const primary = { generate: async () => { throw new Error('down'); } };
    const plan = await planTask('read the file a.txt', '', undefined, { primary }, [{ name: 'read_file' }]);
    assert.equal(plan.source, 'lexical');
    assert.equal(remote.mock.callCount(), 0);
  });

  test('agent_run is listed without an engine and hidden only when disabled', (t) => {
    const saved = { ...process.env };
    t.after(() => { process.env = saved; });
    process.env.NEEDLE_ENGINE_PATH = '/nonexistent/needle3';
    delete process.env.MITOSIS_AGENT_ENABLED;
    delete process.env.MITOSIS_EXTERNAL_ORCHESTRATOR;
    assert.ok(advertisedTools().some((tool) => tool.name === 'agent_run'));
    process.env.MITOSIS_AGENT_ENABLED = 'false';
    assert.ok(!advertisedTools().some((tool) => tool.name === 'agent_run'));
  });
});

describe('completion honesty', () => {
  test('negation stripping keeps file names whole and stops at the next action', () => {
    assert.equal(intentTools('do not delete config.json').includes('delete_file'), false);
    assert.match(stripNegated('read notes without changing it and delete the file old'), /delete the file old/);
  });

  test('several actions or files are not settled by one read', () => {
    for (const task of ['read the file a.txt & delete the file b.txt', 'read the file a.txt plus delete the file b.txt', 'read the files a.txt b.txt']) {
      assert.equal(isTaskSettled(task, [{ tool: 'read_file', args: {} }]), false, task);
    }
  });

  test('a conjunction inside a quoted name does not split the clause', () => {
    const call = [{ tool: 'read_file', args: { path: 'Research and Development.txt' } }];
    assert.equal(isTaskSettled('read the file "Research and Development.txt"', call), true);
  });

  test('words inside quotes do not choose the tool', () => {
    assert.deepEqual(intentTools('search the web for "what time is it in Tokyo"'), ['google_search']);
    assert.deepEqual(intentTools('read "release notes.md"'), ['read_file']);
    assert.deepEqual(intentTools('open "https://example.com"'), ['browser_navigate']);
    assert.deepEqual(intentTools('read "settings.json.backup"'), ['read_file']);
    assert.deepEqual(intentTools('open "browser.log"'), ['read_file']);
  });

  test('a call must answer its own clause', () => {
    const clock = (timezone) => [{ tool: 'get_current_time', args: { timezone } }];
    assert.equal(isTaskSettled('what time is it in Tokyo', clock('Asia/Tokyo')), true);
    assert.equal(isTaskSettled('what time is it in Tokyo', clock('UTC')), false);
    assert.equal(isTaskSettled('what time is it in America/New_York', clock('America/New_York')), true);
    assert.equal(isTaskSettled('what time is it', clock('UTC')), true);
    const reads = [{ tool: 'read_file', args: { path: 'a.txt' } }, { tool: 'read_file', args: { path: 'a.txt' } }];
    assert.equal(isTaskSettled('read the file a.txt and then read the file b.txt', reads), false);
  });

  test('a non-zero exit status is a failure', () => {
    assert.match(toolResultError({ exitCode: 1, stdout: '' }), /code 1/);
    assert.equal(toolResultError({ exitCode: 0 }), undefined);
  });
});
