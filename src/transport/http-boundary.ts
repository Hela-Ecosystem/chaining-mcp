import { createHash, timingSafeEqual } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { isIPv4, isIPv6 } from 'node:net';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

/**
 * Trust boundary of the standalone HTTP transport. Every request passes Host and Origin
 * validation, then the bearer token, before routing, body parsing or any handler runs.
 */

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const MIN_TOKEN_LENGTH = 32;
const CORS_HEADERS = ['accept', 'authorization', 'content-type', 'last-event-id', 'mcp-method', 'mcp-name', 'mcp-protocol-version', 'mcp-session-id'];

export interface HttpSecurityOptions {
  token?: string;
  allowedHosts?: string[];
  allowedOrigins?: string[];
  allowInsecure?: boolean;
  maxBodyBytes?: number;
}

export interface HttpSettings {
  port: number;
  host: string;
  loopback: boolean;
  tokenDigest?: Buffer;
  allowedHosts: string[];
  allowedOrigins: ReadonlySet<string>;
  maxBodyBytes: number;
}

export interface JsonRpcEnvelope {
  jsonrpc: '2.0';
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = -32600, readonly headers: Record<string, string> = {}) {
    super(message);
  }
}

const digest = (value: string): Buffer => createHash('sha256').update(value).digest();
const list = (value: string | undefined): string[] => (value ?? '').split(',').map(entry => entry.trim()).filter(Boolean);

function integer(value: number | string, name: string, min: number, max: number): number {
  const parsed = typeof value === 'number' ? value : /^[0-9]{1,9}$/.test(value.trim()) ? Number(value) : NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${name} must be an integer from ${min} to ${max}`);
  return parsed;
}

/** Only literal loopback addresses count; a name such as "localhost" resolves outside our control. */
export function isLoopbackAddress(host: string): boolean {
  if (isIPv4(host)) return host.startsWith('127.');
  if (!isIPv6(host) || host.includes('%')) return false;
  const canonical = new URL(`http://[${host}]`).hostname;
  return canonical === '[::1]' || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(canonical);
}

function parseAuthority(value: string): { host: string; port?: number } | undefined {
  const match = /^(\[[0-9a-f:.]{2,45}\]|[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?::([0-9]{1,5}))?$/i.exec(value);
  if (!match) return undefined;
  const port = match[2] === undefined ? undefined : Number(match[2]);
  if (port !== undefined && (port < 1 || port > 65535)) return undefined;
  if (!match[1].startsWith('[')) return { host: match[1].toLowerCase(), port };
  return isIPv6(match[1].slice(1, -1)) ? { host: new URL(`http://${match[1]}`).hostname, port } : undefined;
}

function normalizeOrigin(value: string): string | undefined {
  const match = /^https?:\/\/([^/?#@\s\\]+)$/i.exec(value);
  return match && parseAuthority(match[1]) ? new URL(value).origin : undefined;
}

/** Validate the whole HTTP configuration; throws before anything is opened. */
export function resolveHttpSettings(
  bind: { port?: number; host?: string; security?: HttpSecurityOptions },
  defaultPort: number,
  env: NodeJS.ProcessEnv = process.env,
): HttpSettings {
  const security = bind.security ?? {};
  const port = integer(bind.port ?? env['PORT'] ?? defaultPort, 'PORT', 0, 65535);
  const host = (bind.host ?? env['HOST'] ?? '0.0.0.0').trim();
  if (/[\s/@\0]/.test(host)) throw new Error('HOST is not a valid bind address');
  const loopback = isLoopbackAddress(host);

  const insecureFlag = env['MCP_HTTP_ALLOW_INSECURE'] ?? '';
  if (!['', 'true', 'false'].includes(insecureFlag)) throw new Error('MCP_HTTP_ALLOW_INSECURE must be exactly "true" or "false"');
  const allowInsecure = security.allowInsecure ?? insecureFlag === 'true';

  const token = security.token ?? env['MCP_HTTP_TOKEN'];
  if (token !== undefined && (token.length < MIN_TOKEN_LENGTH || token.length > 512 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token))) {
    throw new Error(`MCP_HTTP_TOKEN must be ${MIN_TOKEN_LENGTH}-512 characters of A-Z a-z 0-9 . _ ~ + / - (generate one with: openssl rand -hex 32)`);
  }
  if (token === undefined && !allowInsecure) {
    throw new Error('HTTP transport needs MCP_HTTP_TOKEN (generate one with: openssl rand -hex 32). To run without authentication, set MCP_HTTP_ALLOW_INSECURE=true');
  }

  const allowedHosts = security.allowedHosts ?? list(env['MCP_HTTP_ALLOWED_HOSTS']);
  for (const entry of allowedHosts) {
    const authority = parseAuthority(entry);
    if (!authority || ['0.0.0.0', '[::]'].includes(authority.host)) throw new Error('MCP_HTTP_ALLOWED_HOSTS must list exact host or host:port values');
  }
  if (!loopback && allowedHosts.length === 0) {
    throw new Error(`Binding HTTP to "${host}" needs MCP_HTTP_ALLOWED_HOSTS: the host names or addresses clients use, comma separated`);
  }

  const allowedOrigins = new Set<string>();
  for (const entry of security.allowedOrigins ?? list(env['MCP_HTTP_ALLOWED_ORIGINS'])) {
    const origin = normalizeOrigin(entry);
    if (!origin) throw new Error('MCP_HTTP_ALLOWED_ORIGINS must list exact http(s) origins such as https://app.example.com');
    allowedOrigins.add(origin);
  }

  return {
    port, host, loopback, allowedHosts, allowedOrigins,
    ...(token === undefined ? {} : { tokenDigest: digest(token) }),
    maxBodyBytes: integer(security.maxBodyBytes ?? env['MCP_HTTP_MAX_BODY_BYTES'] ?? DEFAULT_MAX_BODY_BYTES, 'MCP_HTTP_MAX_BODY_BYTES', 1024, 16 * 1024 * 1024),
  };
}

function rawHeader(req: IncomingMessage, name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() === name) values.push(req.rawHeaders[i + 1]);
  }
  return values;
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

export interface RequestContext {
  path: string;
  /** False only on the token-exempt health route. */
  authorized: boolean;
}

export class HttpBoundary {
  private server?: http.Server;
  private hosts = new Set<string>();

  constructor(
    private readonly settings: HttpSettings,
    private readonly handler: (req: IncomingMessage, res: ServerResponse, context: RequestContext) => Promise<void>,
  ) {}

  /** Resolves with the bound port. */
  async listen(): Promise<number> {
    const { host, port, loopback, tokenDigest, allowedHosts } = this.settings;
    const server = http.createServer((req, res) => { void this.handle(req, res); });
    server.headersTimeout = 10_000;
    server.requestTimeout = 30_000;
    server.keepAliveTimeout = 5_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => { server.off('error', reject); resolve(); });
    });
    server.on('error', error => console.error('HTTP server error:', error));
    this.server = server;
    const address = server.address();
    const bound = typeof address === 'object' && address ? address.port : port;
    this.hosts = new Set();
    for (const entry of [...allowedHosts, ...(loopback ? ['localhost', '127.0.0.1', '[::1]', isIPv6(host) ? `[${host}]` : host] : [])]) {
      const authority = parseAuthority(entry)!;
      if (authority.port === undefined) this.hosts.add(authority.host);
      this.hosts.add(`${authority.host}:${authority.port ?? bound}`);
    }
    if (!tokenDigest) console.error('WARNING: HTTP transport is running WITHOUT authentication (MCP_HTTP_ALLOW_INSECURE=true). Anyone who can reach it can run every tool.');
    return bound;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = undefined;
    if (!server) return;
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const target = req.url ?? '';
      if (!/^\/(?!\/)[^\s\\#]*$/.test(target)) throw new HttpError(400, 'Invalid request target');
      const path = target.split('?', 1)[0];
      this.checkHost(req);
      const origin = this.checkOrigin(req);
      if (origin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Access-Control-Expose-Headers', 'mcp-method, mcp-name, mcp-protocol-version');
        res.setHeader('Vary', 'Origin');
      }
      if (req.method === 'OPTIONS') return this.preflight(req, res, origin);
      const authorized = this.isAuthorized(req);
      if (!authorized && !(req.method === 'GET' && path === '/healthz')) {
        throw new HttpError(401, 'Unauthorized', -32001, { 'WWW-Authenticate': 'Bearer realm="mcp"' });
      }
      await this.handler(req, res, { path, authorized });
    } catch (error) {
      if (!(error instanceof HttpError)) console.error('Error handling HTTP request:', error);
      if (res.headersSent || res.destroyed) return void res.destroy();
      const failure = error instanceof HttpError ? error : new HttpError(500, 'Internal server error', -32603);
      sendJson(res, failure.status, { jsonrpc: '2.0', error: { code: failure.code, message: failure.message }, id: null },
        { ...failure.headers, ...(req.complete ? {} : { Connection: 'close' }) });
      req.resume();
    }
  }

  private checkHost(req: IncomingMessage): void {
    const values = rawHeader(req, 'host');
    const authority = values.length === 1 ? parseAuthority(values[0]) : undefined;
    if (!authority) throw new HttpError(400, 'Exactly one valid Host header is required');
    if (!this.hosts.has(authority.port === undefined ? authority.host : `${authority.host}:${authority.port}`)) throw new HttpError(403, 'Host is not allowed');
  }

  private checkOrigin(req: IncomingMessage): string | undefined {
    const values = rawHeader(req, 'origin');
    if (values.length === 0) return undefined;
    const origin = values.length === 1 ? normalizeOrigin(values[0]) : undefined;
    if (!origin || !this.settings.allowedOrigins.has(origin)) throw new HttpError(403, 'Origin is not allowed');
    return origin;
  }

  private isAuthorized(req: IncomingMessage): boolean {
    if (!this.settings.tokenDigest) return true;
    const values = rawHeader(req, 'authorization');
    const match = values.length === 1 ? /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i.exec(values[0]) : null;
    return match !== null && timingSafeEqual(digest(match[1]), this.settings.tokenDigest);
  }

  private preflight(req: IncomingMessage, res: ServerResponse, origin: string | undefined): void {
    const requested = list(rawHeader(req, 'access-control-request-headers').join(',')).map(name => name.toLowerCase());
    const method = rawHeader(req, 'access-control-request-method').join(',');
    if (!origin || !['GET', 'POST'].includes(method) || requested.some(name => !CORS_HEADERS.includes(name))) {
      throw new HttpError(403, 'Preflight is not allowed');
    }
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': CORS_HEADERS.join(', '), 'Cache-Control': 'no-store' });
    res.end();
  }
}

function readBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const tooLarge = new HttpError(413, `Request body exceeds ${maxBytes} bytes`);
  if (Number(req.headers['content-length'] ?? 0) > maxBytes) return Promise.reject(tooLarge);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer): void => {
      size += chunk.length;
      if (size <= maxBytes) return void chunks.push(chunk);
      req.off('data', onData);
      chunks.length = 0;
      reject(tooLarge);
    };
    req.on('data', onData);
    req.once('end', () => resolve(Buffer.concat(chunks)));
    req.once('error', () => reject(new HttpError(400, 'Request was aborted')));
    req.once('close', () => reject(new HttpError(400, 'Request was aborted')));
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read one JSON-RPC message. The method always comes from the body; a differing Mcp-Method header is an error. */
export async function readEnvelope(req: IncomingMessage, maxBytes: number): Promise<JsonRpcEnvelope> {
  if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Content-Type must be application/json');
  if (!['', 'identity'].includes((req.headers['content-encoding'] ?? '').toLowerCase())) throw new HttpError(415, 'Content-Encoding is not supported');
  const raw = await readBody(req, maxBytes);
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    throw new HttpError(400, 'Parse error: body must be valid JSON', -32700);
  }
  if (!isRecord(body) || body['jsonrpc'] !== '2.0') throw new HttpError(400, 'Invalid Request: expected one JSON-RPC 2.0 message');
  const { id, method, params } = body;
  const validId = (typeof id === 'string' && id.length <= 256) || (typeof id === 'number' && Number.isSafeInteger(id));
  if (id !== undefined && !validId) throw new HttpError(400, 'Invalid Request: id must be a string or an integer');
  if (method === undefined ? !(validId && ('result' in body !== 'error' in body)) : typeof method !== 'string' || !/^[\x21-\x7e]{1,128}$/.test(method)) {
    throw new HttpError(400, 'Invalid Request: method must be a non-empty string');
  }
  if (method !== undefined && params !== undefined && !isRecord(params)) throw new HttpError(400, 'Invalid Request: params must be an object');
  const headerMethod = req.headers['mcp-method'];
  if (headerMethod !== undefined && headerMethod !== method) throw new HttpError(400, 'Mcp-Method header does not match the body');
  return body as unknown as JsonRpcEnvelope;
}

/** Map the MCP 2026 stateless headers to what the SDK transport accepts, and echo the routing headers. */
export function normalizeMcpHeaders(req: IncomingMessage, res: ServerResponse): void {
  const clientVersion = req.headers['mcp-protocol-version'] as string | undefined;
  const overrides: Record<string, string> = { accept: 'application/json, text/event-stream' };
  if (!clientVersion || clientVersion === '2026-07-28') overrides['mcp-protocol-version'] = '2025-06-18';
  for (const [name, value] of Object.entries(overrides)) {
    req.headers[name] = value;
    let present = false;
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i].toLowerCase() !== name) continue;
      req.rawHeaders[i + 1] = value;
      present = true;
    }
    if (!present) req.rawHeaders.push(name, value);
  }
  for (const name of ['mcp-method', 'mcp-name']) {
    const value = req.headers[name];
    if (value) res.setHeader(name, value);
  }
  res.setHeader('mcp-protocol-version', clientVersion || '2026-07-28');
}

/** Serve one message with a fresh server and transport, and release both when the response ends. */
export async function serveStateless(serverFactory: () => Server, req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
  const server = serverFactory();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const release = (): void => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  };
  res.once('close', release);
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    release();
    throw error;
  }
}
