import test, { after, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { ChainingMCPServer } from './.dist/server.js';
import { HttpAdapter } from './.dist/transport/http-adapter.js';
import { isLoopbackAddress, resolveHttpSettings } from './.dist/transport/http-boundary.js';
import { RunStore } from './.dist/agent/run-store.js';

const TOKEN = 'test-token-0123456789abcdef0123456789';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const ORIGIN = 'https://app.example.com';
const dir = mkdtempSync(join(tmpdir(), 'mitosis-http-'));
after(() => rmSync(dir, { recursive: true, force: true }));

let port, adapter, runStore, built = 0;
const factory = () => {
  built++;
  const server = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [] }));
  return server;
};

/** node:http keeps Host and duplicate headers under test control; fetch does not. */
function send({ method = 'GET', path = '/', headers = {}, body, to = port } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: to, method, path, headers: { Host: `127.0.0.1:${to}`, ...headers } }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        resolve({ status: res.statusCode, headers: res.headers, text, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}
const rpc = (message, headers = {}) => send({
  method: 'POST', body: typeof message === 'string' ? message : JSON.stringify(message),
  headers: { 'Content-Type': 'application/json', ...AUTH, ...headers },
});
const call = (method, params, id = 1) => rpc({ jsonrpc: '2.0', id, method, params });
const raw = text => new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
  let out = '';
  socket.on('data', c => { out += c; });
  socket.on('close', () => resolve(out));
  socket.on('error', reject);
});

before(async () => {
  runStore = new RunStore(join(dir, 'runs.db'));
  adapter = new HttpAdapter(factory, {
    port: 0, host: '127.0.0.1', runStore,
    security: { token: TOKEN, allowedOrigins: [ORIGIN], allowedHosts: ['hela.example', 'hela.example:8443'], maxBodyBytes: 2048 },
  });
  port = await adapter.start();
});
after(async () => { await adapter.close(); runStore.close(); });

describe('HTTP configuration', () => {
  const resolve = (bind, env = {}) => resolveHttpSettings(bind, 8011, env);
  const secure = { MCP_HTTP_TOKEN: TOKEN, MCP_HTTP_ALLOWED_HOSTS: 'hela.example' };

  test('a token is required on every bind unless the insecure opt-in is exact', () => {
    for (const host of ['0.0.0.0', '127.0.0.1', '::1', 'localhost']) assert.throws(() => resolve({ host }), /MCP_HTTP_TOKEN/);
    for (const flag of ['1', 'TRUE', 'yes']) assert.throws(() => resolve({ host: '127.0.0.1' }, { MCP_HTTP_ALLOW_INSECURE: flag }), /exactly/);
    assert.equal(resolve({ host: '127.0.0.1' }, { MCP_HTTP_ALLOW_INSECURE: 'true' }).tokenDigest, undefined);
  });

  test('a bad token never falls back to insecure mode, and is not echoed', () => {
    for (const token of ['', 'short', 'x'.repeat(31), `${'x'.repeat(40)} y`, 'é'.repeat(40)]) {
      assert.throws(() => resolve({ host: '127.0.0.1' }, { MCP_HTTP_TOKEN: token, MCP_HTTP_ALLOW_INSECURE: 'true' }),
        error => /MCP_HTTP_TOKEN must be/.test(error.message) && (token.length < 5 || !error.message.includes(token)));
    }
    assert.ok(resolve({ host: '127.0.0.1' }, { MCP_HTTP_TOKEN: TOKEN, MCP_HTTP_ALLOW_INSECURE: 'true' }).tokenDigest);
  });

  test('network binds need concrete allowed hosts, also in insecure mode', () => {
    for (const host of ['0.0.0.0', '::', '', '192.168.1.5', 'localhost', '::ffff:10.0.0.1']) {
      assert.throws(() => resolve({ host }, { MCP_HTTP_TOKEN: TOKEN }), /MCP_HTTP_ALLOWED_HOSTS/, host);
      assert.throws(() => resolve({ host }, { MCP_HTTP_ALLOW_INSECURE: 'true' }), /MCP_HTTP_ALLOWED_HOSTS/, host);
      assert.equal(resolve({ host }, secure).loopback, false);
    }
    for (const bad of ['*', '0.0.0.0', '[::]:80', 'a/b', 'u@h', 'h:0', 'h:99999', 'https://h']) {
      assert.throws(() => resolve({}, { ...secure, MCP_HTTP_ALLOWED_HOSTS: bad }), /exact host/, bad);
    }
    assert.equal(resolve({}, secure).host, '0.0.0.0', 'the default bind stays network-wide');
  });

  test('ports, origins and the body limit are validated', () => {
    for (const value of ['abc', '-1', '65536', '80x', '1e3', '']) assert.throws(() => resolve({}, { ...secure, PORT: value }), /PORT/, value);
    assert.throws(() => resolve({ port: NaN }, secure), /PORT/);
    for (const origin of ['null', '*', 'https://a/', 'https://u@a', 'ftp://a', 'a.example']) {
      assert.throws(() => resolve({}, { ...secure, MCP_HTTP_ALLOWED_ORIGINS: origin }), /ORIGINS/, origin);
    }
    for (const size of ['0', '100', '99999999']) assert.throws(() => resolve({}, { ...secure, MCP_HTTP_MAX_BODY_BYTES: size }), /MAX_BODY/);
  });

  test('only literal loopback addresses are loopback', () => {
    for (const host of ['127.0.0.1', '127.8.9.1', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(host), true, host);
    for (const host of ['localhost', '0.0.0.0', '::', '127.1', '128.0.0.1', '::ffff:10.0.0.1', '127.0.0.1.evil.example', '']) assert.equal(isLoopbackAddress(host), false, host);
  });

  test('ChainingMCPServer refuses to start HTTP without a token', async () => {
    const saved = process.env.MCP_HTTP_TOKEN;
    delete process.env.MCP_HTTP_TOKEN;
    const server = new ChainingMCPServer();
    try {
      await assert.rejects(server.start({ transport: 'http', port: 0 }), /MCP_HTTP_TOKEN/);
    } finally {
      if (saved !== undefined) process.env.MCP_HTTP_TOKEN = saved;
      await server.stop();
    }
  });

  test('insecure mode warns once and keeps the Host check', async () => {
    const logged = [];
    const original = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    const open = new HttpAdapter(factory, { port: 0, host: '127.0.0.1', security: { allowInsecure: true } });
    try {
      const to = await open.start();
      assert.equal((await send({ path: '/discovery', to })).status, 200);
      assert.equal((await send({ path: '/discovery', to, headers: { Host: 'evil.example' } })).status, 403);
    } finally {
      console.error = original;
      await open.close();
    }
    assert.equal(logged.filter(line => /WITHOUT authentication/.test(line)).length, 1);
  });
});

describe('HTTP boundary', () => {
  test('only GET /healthz works without a token, and says nothing but ok', async () => {
    const open = await send({ path: '/healthz' });
    assert.deepEqual([open.status, open.json], [200, { status: 'ok' }]);
    const full = (await send({ path: '/healthz', headers: AUTH })).json;
    assert.deepEqual([full.server, full.role, full.transport], ['chaining-mcp', 'hela-mitosis', 'stateless-http']);

    runStore.createRun('private task', { runId: 'auth-run' });
    const before = built;
    const requests = [
      { path: '/discovery' }, { path: '/mcp' }, { path: '/' }, { path: '/nope' }, { path: '/healthz/' }, { path: '/x/../healthz' }, { method: 'POST', path: '/healthz' },
      ...['tools/list', 'server/discover', 'tasks/list', 'tasks/get', 'tasks/update'].map(method => ({
        method: 'POST', path: '/mcp', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { taskId: 'auth-run', status: 'cancelled' } }),
      })),
    ];
    for (const request of requests) {
      const res = await send(request);
      assert.equal(res.status, 401, JSON.stringify(request));
      assert.match(res.headers['www-authenticate'], /^Bearer/);
      assert.ok(!res.text.includes('private'));
    }
    assert.equal(built, before, 'no server is built for a rejected request');
    assert.equal(runStore.getRun('auth-run').run.status, 'running');
  });

  test('exactly one valid bearer header is accepted', async () => {
    const bad = [TOKEN, `Basic ${TOKEN}`, `Bearer ${TOKEN}x`, `Bearer ${TOKEN.slice(1)}`, 'Bearer ', `Bearer ${TOKEN}, Bearer ${TOKEN}`, [`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]];
    for (const Authorization of bad) assert.equal((await send({ path: '/discovery', headers: { Authorization } })).status, 401, String(Authorization));
    assert.equal((await send({ path: `/discovery?access_token=${TOKEN}&token=${TOKEN}` })).status, 401);
    const ok = await send({ path: '/discovery', headers: AUTH });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.equal(ok.json.capabilities.tasks.enabled, true);
  });

  test('Host must match the allowlist on every route', async () => {
    for (const Host of [`localhost:${port}`, `[::1]:${port}`, 'hela.example', 'HELA.example:8443', `hela.example:${port}`]) {
      assert.equal((await send({ path: '/healthz', headers: { Host } })).status, 200, Host);
    }
    for (const Host of ['evil.example', '127.0.0.1:1', 'hela.example:9', `hela.example.evil:${port}`, `0.0.0.0:${port}`]) {
      assert.equal((await send({ path: '/healthz', headers: { Host, 'X-Forwarded-Host': 'hela.example', Forwarded: 'host=hela.example' } })).status, 403, Host);
    }
    for (const Host of [`u@127.0.0.1:${port}`, 'a b', '127.0.0.1:', `127.0.0.1:${port}/x`]) {
      assert.equal((await send({ path: '/healthz', headers: { Host } })).status, 400, Host);
    }
    const good = `Host: 127.0.0.1:${port}\r\n`;
    for (const headers of [good + 'Host: evil.example\r\n', good + good]) {
      assert.match(await raw(`GET /healthz HTTP/1.1\r\n${headers}Connection: close\r\n\r\n`), /^HTTP\/1.1 400/);
    }
    assert.match(await raw('GET /healthz HTTP/1.0\r\n\r\n'), /^HTTP\/1.1 400/);
  });

  test('only origin-form request targets are accepted', async () => {
    for (const target of ['http://127.0.0.1/healthz', '//evil/healthz', '*', '/a\\b']) {
      assert.match(await raw(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`), /^HTTP\/1.1 400/, target);
    }
  });

  test('Origin is optional but must match exactly when present', async () => {
    const ok = await send({ path: '/discovery', headers: { ...AUTH, Origin: ORIGIN } });
    assert.deepEqual([ok.status, ok.headers['access-control-allow-origin'], ok.headers.vary], [200, ORIGIN, 'Origin']);
    for (const Origin of ['null', 'http://app.example.com', `${ORIGIN}:444`, `${ORIGIN}.evil`, `${ORIGIN}/`, 'https://u@app.example.com', `http://127.0.0.1:${port}`, [ORIGIN, ORIGIN]]) {
      for (const path of ['/healthz', '/discovery']) {
        const res = await send({ path, headers: { ...AUTH, Origin } });
        assert.equal(res.status, 403, String(Origin));
        assert.equal(res.headers['access-control-allow-origin'], undefined);
      }
    }
  });

  test('preflight answers only an approved origin, method and headers', async () => {
    const ask = headers => send({ method: 'OPTIONS', path: '/mcp', headers });
    const ok = await ask({ Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'Authorization, content-type' });
    assert.deepEqual([ok.status, ok.text, ok.headers['access-control-allow-origin']], [204, '', ORIGIN]);
    assert.equal((await ask({})).status, 403);
    assert.equal((await ask({ Origin: 'https://evil.example', 'Access-Control-Request-Method': 'POST' })).status, 403);
    assert.equal((await ask({ Origin: ORIGIN, 'Access-Control-Request-Method': 'DELETE' })).status, 403);
    assert.equal((await ask({ Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'x-evil' })).status, 403);
  });
});

describe('HTTP messages', () => {
  test('tools/list still works and echoes the routing headers', async () => {
    const res = await rpc({ jsonrpc: '2.0', id: 'req-1', method: 'tools/list', params: {} }, { Accept: 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'tools/list', 'mcp-name': 'n' });
    assert.equal(res.status, 200);
    assert.deepEqual([res.headers['mcp-method'], res.headers['mcp-name'], res.headers['mcp-protocol-version']], ['tools/list', 'n', '2026-07-28']);
    assert.deepEqual(res.json.result.tools, []);
    assert.equal((await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
    assert.equal((await rpc({ jsonrpc: '2.0', id: 9, result: {} })).status, 202);
    assert.equal((await call('server/discover')).json.result.role, 'hela-mitosis');
  });

  test('oversized bodies get 413, announced or streamed', async () => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(4096) } });
    assert.equal((await rpc(body)).status, 413);
    assert.equal((await rpc(body, { 'Transfer-Encoding': 'chunked' })).status, 413);
    assert.equal((await call('server/discover')).status, 200, 'the server keeps serving');
  });

  test('malformed input gets 4xx and never falls back to the Mcp-Method header', async () => {
    const message = { jsonrpc: '2.0', id: 1, method: 'server/discover' };
    const bad = ['', '{', 'null', '[]', '1', '"x"', JSON.stringify([message]), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]),
      ...[{ ...message, jsonrpc: '1.0' }, { ...message, method: 7 }, { ...message, method: '' }, { ...message, method: null }, { ...message, id: {} }, { ...message, id: null },
        { ...message, id: 1.5 }, { ...message, params: [] }, { jsonrpc: '2.0', id: 1 }].map(value => JSON.stringify(value))];
    for (const body of bad) {
      const res = await send({ method: 'POST', path: '/mcp', body, headers: { 'Content-Type': 'application/json', 'mcp-method': 'tasks/list', ...AUTH } });
      assert.equal(res.status, 400, String(body));
      assert.equal(res.json.result, undefined);
    }
    assert.equal((await rpc(message, { 'mcp-method': 'tasks/list' })).status, 400, 'header and body disagree');
    assert.equal((await rpc(message, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await rpc(message, { 'Content-Encoding': 'gzip' })).status, 415);
    assert.equal((await send({ method: 'DELETE', path: '/mcp', headers: AUTH })).status, 405);
    assert.equal((await send({ path: '/', headers: AUTH })).status, 405);
    assert.equal((await send({ path: '/nope', headers: AUTH })).status, 404);
  });

  test('a handler failure is a generic 500', async () => {
    const broken = new HttpAdapter(() => { throw new Error('/secret/path'); }, { port: 0, host: '127.0.0.1', security: { token: TOKEN } });
    const original = console.error;
    console.error = () => {};
    try {
      const to = await broken.start();
      const res = await send({ method: 'POST', to, headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
      assert.equal(res.status, 500);
      assert.ok(!res.text.includes('secret'));
    } finally {
      console.error = original;
      await broken.close();
    }
  });

  test('a client that disconnects mid-body does not disturb the server', async () => {
    await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{`);
        setTimeout(() => { socket.destroy(); resolve(); }, 30);
      });
    });
    assert.equal((await call('server/discover')).status, 200);
  });
});

describe('tasks extension', () => {
  test('get and list validate their input', async () => {
    runStore.createRun('one', { runId: 'run-1' });
    assert.equal((await call('tasks/get', { taskId: 'run-1' })).json.result.task.id, 'run-1');
    assert.equal((await call('tasks/get', { runId: 'run-1' })).status, 200);
    assert.equal((await call('tasks/get', { taskId: 'absent' })).status, 404);
    for (const taskId of [undefined, null, '', ' ', 7, {}, ['run-1'], 'x'.repeat(257)]) {
      for (const method of ['tasks/get', 'tasks/update']) {
        const res = await call(method, { taskId, status: 'failed' });
        assert.deepEqual([res.status, res.json.error.code], [400, -32602], JSON.stringify(taskId));
      }
    }
    assert.ok((await call('tasks/list')).json.result.tasks.length >= 1);
    assert.equal((await call('tasks/list', { limit: 1 })).json.result.tasks.length, 1);
    for (const limit of [0, -1, 101, 1.5, '5', false, {}, [1]]) assert.equal((await call('tasks/list', { limit })).status, 400, JSON.stringify(limit));
    assert.equal((await call('tasks/delete', { taskId: 'run-1' })).json.error.code, -32601);
    assert.equal((await rpc({ jsonrpc: '2.0', method: 'tasks/update', params: { taskId: 'run-1', status: 'failed' } })).status, 400, 'a notification cannot change a task');
    assert.equal(runStore.getRun('run-1').run.status, 'running');
  });

  test('update ends a running task once', async () => {
    const update = (taskId, status) => call('tasks/update', { taskId, status });
    runStore.createRun('two', { runId: 'run-2' });
    for (const status of [undefined, '', 'running', 'done', 7, 'constructor']) assert.equal((await update('run-2', status)).status, 400, String(status));
    assert.equal((await update('absent', 'failed')).status, 404);
    assert.deepEqual((await update('run-2', 'failed')).json.result, { ok: true, taskId: 'run-2', status: 'failed' });
    assert.equal((await update('run-2', 'failed')).status, 200, 'repeating the same status is harmless');
    assert.equal((await update('run-2', 'completed')).status, 409);
    assert.equal(runStore.getRun('run-2').run.status, 'failed');
    runStore.finishRun('run-2', 'completed');
    assert.equal(runStore.getRun('run-2').run.status, 'completed', 'the orchestrator can still finish a resumed run');
  });

  test('without a run store the methods report it', async () => {
    const bare = new HttpAdapter(factory, { port: 0, host: '127.0.0.1', security: { token: TOKEN } });
    try {
      const to = await bare.start();
      const res = await send({ method: 'POST', to, headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tasks/list' }) });
      assert.equal(res.status, 503);
    } finally {
      await bare.close();
    }
  });
});
