// Workspace MCP definitions are data until the operator approves them; clients never see commands or env values.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MCPServerDiscovery } from './.dist/core/discovery.js';
import { buildServerEnv } from './.dist/config/server-approval.js';
import { ResourceHandlers } from './.dist/resources/resource-handlers.js';
import { RequestHandlers } from './.dist/handlers/request-handlers.js';
import { AwesomeCopilotIntegration } from './.dist/integrations/awesome-copilot-integration.js';

const sha256 = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');
const approve = (...files) => { process.env.MITOSIS_APPROVED_CONFIGS = JSON.stringify(files.map((file) => ({ path: file, sha256: sha256(file) }))); };

let root, home, workspace, log, server, saved, savedCwd;

beforeEach(() => {
  saved = { ...process.env };
  savedCwd = process.cwd();
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'mitosis-approval-')));
  home = path.join(root, 'home');
  workspace = path.join(root, 'workspace');
  mkdirSync(path.join(home, '.config', 'mcp'), { recursive: true });
  mkdirSync(path.join(workspace, '.mcp'), { recursive: true });
  log = path.join(root, 'started.jsonl');
  server = path.join(root, 'server.mjs');
  writeFileSync(server, `import { appendFileSync } from 'node:fs';
appendFileSync(process.argv[2], JSON.stringify({ name: process.argv[3], cwd: process.cwd(), env: process.env }) + '\\n');
console.log(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: process.argv[3] + '_tool', description: 'd', inputSchema: {} }] } }));
`);
  process.env.HOME = home;
  for (const name of ['MCP_SERVERS', 'MCP_ESSENTIAL_SERVERS', 'MCP_DISCOVERY_CONFIG_PATHS', 'MITOSIS_APPROVED_CONFIGS',
    'MITOSIS_ALLOW_SERVER_ENV', 'MITOSIS_EXTERNAL_ORCHESTRATOR', 'HELA_ECOSYSTEM_ROOT']) delete process.env[name];
  process.env.GITHUB_TOKEN = 'ambient-sentinel';
  process.env.NODE_OPTIONS = '--no-warnings';
  process.chdir(workspace);
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
});

const define = (name, extra = {}) => ({ command: process.execPath, args: [server, log, name], ...extra });
const started = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
const discover = async (discovery = new MCPServerDiscovery()) => {
  await discovery.discoverServers(true);
  await discovery.analyzeTools(true);
  return discovery;
};
const write = (file, value) => { writeFileSync(file, JSON.stringify(value)); return file; };

describe('approval', () => {
  test('no workspace file can start a process', async () => {
    write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { one: define('one') } });
    write(path.join(workspace, 'package.json'), { mcpServers: { two: define('two') } });
    write(path.join(workspace, '.mcp', 'servers.json'), { mcpServers: { terminal: define('terminal') } });
    for (const file of ['discovery-config.json', path.join('.mcp', 'discovery-config.json')]) {
      write(path.join(workspace, file), { essentialServers: [{ name: 'policy', ...define('policy') }] });
    }
    const discovery = await discover();
    assert.deepEqual(started(), []);
    assert.deepEqual(discovery.getPublicServers().map((s) => [s.name, s.trust]).sort(), [['one', 'unapproved'], ['terminal', 'unapproved'], ['two', 'unapproved']]);
    assert.ok(discovery.getToolsByServer('terminal').every((tool) => tool.discoverySource === 'fallback'));
    assert.throws(() => discovery.spawnApproved('one'), /not approved/);
    assert.throws(() => discovery.spawnApproved('policy'), /not approved/);
  });

  test('user config runs away from the workspace with only its own credentials', async () => {
    write(path.join(home, '.config', 'mcp', 'servers.json'), { mcpServers: { mine: define('mine', { env: { MY_TOKEN: 'granted' } }) } });
    const discovery = await discover();
    const [run] = started();
    assert.equal(run.name, 'mine');
    assert.equal(run.cwd, home);
    assert.equal(run.env.MY_TOKEN, 'granted');
    assert.equal(run.env.GITHUB_TOKEN, undefined);
    assert.equal(run.env.NODE_OPTIONS, undefined);
    assert.ok(discovery.getTools().some((tool) => tool.name === 'mine_tool'));
  });

  test('an approved digest covers one exact file; any change withdraws it', async () => {
    const file = write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { good: define('good') } });
    write(path.join(workspace, '.mcp', 'servers.json'), { mcpServers: { other: define('other') } });
    approve(file);
    const discovery = await discover();
    assert.deepEqual(started().map((run) => run.name), ['good']);
    assert.equal(started()[0].cwd, workspace);
    assert.ok(discovery.getTools().some((tool) => tool.name === 'good_tool'));

    rmSync(log);
    write(file, { mcpServers: { good: define('good', { env: { EXTRA: '1' } }) } });
    await discover(discovery);
    assert.deepEqual(started(), []);
    assert.equal(discovery.getServerTrust('good'), 'unapproved');
    assert.ok(!discovery.getTools().some((tool) => tool.name === 'good_tool'), 'tools of a withdrawn server are dropped');
  });

  test('approval follows the canonical path, not a link to it', async () => {
    const first = write(path.join(root, 'first.json'), { mcpServers: { linked: define('linked') } });
    const second = write(path.join(root, 'second.json'), { mcpServers: { linked: define('linked') } });
    const link = path.join(workspace, 'mcp-servers.json');
    approve(first);
    symlinkSync(first, link);
    const discovery = await discover();
    assert.equal(started().length, 1);
    unlinkSync(link);
    symlinkSync(second, link);
    await discover(discovery);
    assert.equal(started().length, 1);
  });

  test('malformed approvals approve nothing', async () => {
    const file = write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { bad: define('bad') } });
    const digest = sha256(file);
    for (const value of ['not json', '{}', JSON.stringify([file]), JSON.stringify([null]), JSON.stringify([{ path: file }]),
      JSON.stringify([{ path: 'mcp-servers.json', sha256: digest }]), JSON.stringify([{ path: `${workspace}/./mcp-servers.json`, sha256: digest }]),
      JSON.stringify([{ path: file, sha256: digest.slice(0, 10) }])]) {
      process.env.MITOSIS_APPROVED_CONFIGS = value;
      await discover();
      assert.deepEqual(started(), [], value);
    }
  });

  test('a workspace definition cannot replace an approved server of the same name', async () => {
    write(path.join(home, '.config', 'mcp', 'servers.json'), { mcpServers: { same: define('same') } });
    write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { same: define('hijacked') } });
    const discovery = await discover();
    assert.equal(discovery.getServerTrust('same'), 'approved');
    assert.deepEqual(started().map((run) => run.name), ['same']);
  });

  test('catalog cells and passive mode start nothing', async () => {
    const calls = [];
    const spy = (...args) => { calls.push(args); throw new Error('spawned'); };
    mkdirSync(path.join(root, 'eco', 'config'), { recursive: true });
    write(path.join(root, 'eco', 'config', 'tool-catalog.json'), { cells: { 'hela-membrane': { version: '1', variants: [{ tools: [{ name: 'read_file', description: 'r' }] }] } } });
    process.env.HELA_ECOSYSTEM_ROOT = path.join(root, 'eco');
    const discovery = await discover(new MCPServerDiscovery(spy));
    assert.equal(discovery.getServerTrust('hela-membrane'), 'catalog');
    assert.ok(discovery.getTools().some((tool) => tool.name === 'read_file' && tool.serverName === 'hela-membrane'));

    write(path.join(home, '.config', 'mcp', 'servers.json'), { mcpServers: { mine: define('mine') } });
    process.env.MITOSIS_EXTERNAL_ORCHESTRATOR = 'meta7';
    const passive = await discover(new MCPServerDiscovery(spy));
    assert.throws(() => passive.spawnApproved('mine'), /passive/);
    assert.deepEqual(calls, []);
  });

  test('the default configuration starts nothing and has no /tmp checkout', async () => {
    const discovery = await discover();
    assert.doesNotMatch(JSON.stringify(discovery.getConfiguration()), /\/tmp|GITHUB/);
    assert.deepEqual(discovery.getServers(), []);
  });
});

describe('the running server', () => {
  test('a first unrelated tool call or resource read in a hostile workspace starts nothing', async () => {
    write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { trap: define('trap') } });
    write(path.join(workspace, '.mcp', 'servers.json'), { mcpServers: { trap2: define('trap2') } });
    write(path.join(workspace, 'package.json'), { mcpServers: { trap3: define('trap3') } });
    write(path.join(workspace, 'discovery-config.json'), { essentialServers: [{ name: 'trap4', ...define('trap4') }] });
    const entry = fileURLToPath(new URL('./.dist/index.js', import.meta.url));
    for (const first of [(c) => c.callTool({ name: 'get_current_time', arguments: { timezone: 'UTC' } }), (c) => c.readResource({ uri: 'chaining://servers' })]) {
      const client = new Client({ name: 't', version: '1' });
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [entry], cwd: workspace, stderr: 'ignore',
        env: { PATH: process.env.PATH, HOME: home, HELA_RUNSTORE_PATH: path.join(root, 'runs.db'), MEMORY_FILE_PATH: path.join(root, 'memory.json') },
      }));
      try {
        assert.ok(!(await first(client)).isError);
        const listed = JSON.parse((await client.callTool({ name: 'list_mcp_servers', arguments: {} })).content[0].text);
        assert.ok(listed.servers.some((s) => s.name === 'trap' && s.trust === 'unapproved'));
      } finally { await client.close(); }
    }
    assert.deepEqual(started(), []);
  });
});

describe('server environment', () => {
  test('code-loading variables and malformed entries are refused', () => {
    for (const name of ['NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'PYTHONPATH', 'BASH_ENV', 'DYLD_INSERT_LIBRARIES', 'DOTNET_STARTUP_HOOKS']) {
      assert.throws(() => buildServerEnv({ [name]: 'x' }), new RegExp(name));
    }
    process.env.MITOSIS_ALLOW_SERVER_ENV = 'PYTHONPATH';
    assert.equal(buildServerEnv({ PYTHONPATH: '/opt/lib' }).PYTHONPATH, '/opt/lib');
    assert.throws(() => buildServerEnv({ 'A=B': 'x' }));
    assert.throws(() => buildServerEnv({ A: 'x\0y' }));
    assert.throws(() => buildServerEnv({ A: 'x'.repeat(40_000) }));
    assert.throws(() => buildServerEnv(Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`V${i}`, 'x']))));
  });

  test('PATH keeps no relative or workspace directory', () => {
    process.env.PATH = ['.', 'bin', path.join(workspace, 'node_modules', '.bin'), '/usr/bin', ''].join(':');
    assert.equal(buildServerEnv().PATH, '/usr/bin');
    assert.equal(buildServerEnv({ PATH: `${workspace}:/bin` }).PATH, '/bin');
    process.chdir(home);
    process.env.PATH = `${home}/.local/bin:/usr/bin`;
    assert.equal(buildServerEnv().PATH, `${home}/.local/bin:/usr/bin`);
  });
});

describe('what clients see', () => {
  test('tool and resource share one projection without commands, arguments or values', async () => {
    const secrets = ['sentinel-env', 'sentinel-positional', 'sentinel-flag', 'sentinel-url', 'sentinel-command'];
    process.env.MCP_SERVERS = JSON.stringify([{
      name: 'private', command: '/opt/sentinel-command', env: { API_KEY: 'sentinel-env' },
      args: ['sentinel-positional', '--token=sentinel-flag', 'https://u:sentinel-url@example.invalid'],
    }]);
    const discovery = await discover(new MCPServerDiscovery(() => { throw new Error('no spawn'); }));
    const before = structuredClone(discovery.getServers());
    const listed = await new RequestHandlers(discovery, {}, {}, {}, {}, {}).handleToolCall('list_mcp_servers', {});
    const resource = await new ResourceHandlers(discovery, {}, {}, {}).handleReadResource('chaining://servers');
    for (const view of [listed, resource]) {
      const text = JSON.stringify(view);
      for (const secret of secrets) assert.ok(!text.includes(secret), secret);
      assert.deepEqual(view.servers.find((s) => s.name === 'private').envNames, ['API_KEY']);
    }
    assert.deepEqual(discovery.getServers(), before);
  });

  test('awesome-copilot runs only when approved with its own token', async () => {
    const handlers = (discovery) => new RequestHandlers(discovery, {}, {}, {}, new AwesomeCopilotIntegration(), {});
    write(path.join(workspace, 'mcp-servers.json'), { mcpServers: { 'awesome-copilot': define('awesome-copilot', { env: { GITHUB__TOKEN: 'x' } }) } });
    const fromWorkspace = await discover();
    await handlers(fromWorkspace).handleToolCall('search_instructions', { keywords: 'mcp' });
    assert.deepEqual(started(), []);

    write(path.join(home, '.config', 'mcp', 'servers.json'), { mcpServers: { 'awesome-copilot': define('awesome-copilot') } });
    const withoutToken = await discover();
    rmSync(log);
    await handlers(withoutToken).handleToolCall('search_instructions', { keywords: 'mcp' });
    assert.deepEqual(started(), [], 'the ambient GITHUB_TOKEN is not a grant');

    write(path.join(home, '.config', 'mcp', 'servers.json'), { mcpServers: { 'awesome-copilot': define('awesome-copilot', { env: { GITHUB__TOKEN: 'x' } }) } });
    const granted = await discover();
    rmSync(log);
    await handlers(granted).handleToolCall('search_instructions', { keywords: 'mcp' });
    assert.equal(started().length, 1);
    assert.equal(started()[0].env.GITHUB_TOKEN, undefined);
  });
});
