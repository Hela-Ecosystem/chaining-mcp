import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { RunStore, TERMINAL_RUN_STATUSES, type RunStatus } from '../agent/run-store.js';
import { MCP_SERVER_VERSION } from '../version.js';
import { orchestratorMode } from '../config/orchestrator-mode.js';
import {
  HttpBoundary, HttpError, normalizeMcpHeaders, readEnvelope, resolveHttpSettings, sendJson, serveStateless,
  type HttpSecurityOptions, type HttpSettings, type JsonRpcEnvelope, type RequestContext,
} from './http-boundary.js';

export interface HttpAdapterOptions {
  port?: number;
  host?: string;
  runStore?: RunStore;
  serverFactory?: () => Server;
  /** Overrides the MCP_HTTP_* environment settings. */
  security?: HttpSecurityOptions;
}

/** Additive health fields, present only in passive mode so the autonomous payload is unchanged. */
function passiveFields(): Record<string, unknown> {
  const { passive, externalOrchestrator } = orchestratorMode();
  return passive ? { mode: 'passive', externalOrchestrator } : {};
}

/**
 * MCP 2026 Stateless HTTP Transport Adapter (P2-D1).
 *
 * Implements MCP 2026 stateless HTTP semantics:
 * - Transport-independent core (stdio remains default, HTTP adapter opt-in).
 * - Streamable HTTP in stateless mode (fresh transport & server per request).
 * - No protocol sessions stored; state is tracked via explicit RunStore handles.
 * - Inspects and echoes Mcp-Method and Mcp-Name headers.
 * - Supports MCP 2026 Tasks-as-extension (tasks/get, tasks/list, tasks/update).
 * - Exposes health check (/healthz) and discovery (/discovery, /mcp).
 * - Host, Origin and bearer token are checked by HttpBoundary before any route here runs.
 */
export class HttpAdapter {
  private readonly serverFactory: () => Server;
  private readonly runStore?: RunStore;
  private readonly settings: HttpSettings;
  private readonly boundary: HttpBoundary;

  /** Throws when the HTTP configuration is incomplete or invalid. */
  constructor(serverOrFactory: Server | (() => Server), options: HttpAdapterOptions = {}) {
    this.serverFactory = typeof serverOrFactory === 'function'
      ? serverOrFactory
      : (options.serverFactory ?? (() => serverOrFactory));
    this.runStore = options.runStore;
    this.settings = resolveHttpSettings(options, 8011);
    this.boundary = new HttpBoundary(this.settings, (req, res, context) => this.route(req, res, context));
  }

  /** Resolves with the bound port. */
  async start(): Promise<number> {
    const port = await this.boundary.listen();
    console.error(`Chaining MCP Server running on HTTP (${this.settings.host}:${port}, stateless MCP 2026)`);
    return port;
  }

  async close(): Promise<void> {
    await this.boundary.close();
  }

  private async route(req: IncomingMessage, res: ServerResponse, { path, authorized }: RequestContext): Promise<void> {
    if (req.method === 'GET' && path === '/healthz') {
      return sendJson(res, 200, authorized ? {
        status: 'ok',
        server: 'chaining-mcp',
        role: 'hela-mitosis',
        transport: 'stateless-http',
        version: MCP_SERVER_VERSION,
        protocolVersion: '2026-07-28',
        ...passiveFields(),
      } : { status: 'ok' });
    }

    if (req.method === 'GET' && (path === '/discovery' || path === '/mcp')) {
      return sendJson(res, 200, {
        name: 'chaining-mcp-server',
        version: MCP_SERVER_VERSION,
        protocolVersion: '2026-07-28',
        role: 'hela-mitosis',
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          tasks: { enabled: true },
        },
        cache: {
          tools: { ttlMs: 300000, scope: 'global' },
          resources: { ttlMs: 300000, scope: 'global' },
        },
        endpoints: { mcp: '/mcp', health: '/healthz', discovery: '/discovery' },
      }, { 'mcp-protocol-version': '2026-07-28' });
    }

    if (path !== '/' && path !== '/mcp') throw new HttpError(404, 'Not found');
    if (req.method !== 'POST') {
      throw new HttpError(405, 'Method not allowed in stateless mode. Use POST.', -32000, { Allow: 'POST, GET' });
    }

    const body = await readEnvelope(req, this.settings.maxBodyBytes);
    normalizeMcpHeaders(req, res);
    if (body.method?.startsWith('tasks/')) return this.handleTask(res, body);
    if (body.method === 'server/discover') {
      return sendJson(res, 200, {
        jsonrpc: '2.0',
        id: body.id ?? null,
        result: {
          name: 'chaining-mcp-server',
          version: MCP_SERVER_VERSION,
          protocolVersion: '2026-07-28',
          role: 'hela-mitosis',
          capabilities: { tools: {}, resources: {}, tasks: {} },
          cache: {
            tools: { ttlMs: 300000, scope: 'global' },
            resources: { ttlMs: 300000, scope: 'global' },
          },
        },
      });
    }
    await serveStateless(this.serverFactory, req, res, body);
  }

  private handleTask(res: ServerResponse, { id, method, params = {} }: JsonRpcEnvelope): void {
    const fail = (status: number, code: number, message: string): void =>
      sendJson(res, status, { jsonrpc: '2.0', id: id ?? null, error: { code, message } });
    const succeed = (result: unknown): void => sendJson(res, 200, { jsonrpc: '2.0', id, result });

    if (id === undefined) return fail(400, -32600, 'Invalid Request: task methods need an id');
    if (method !== 'tasks/get' && method !== 'tasks/list' && method !== 'tasks/update') return fail(404, -32601, 'Method not found');
    if (!this.runStore) return fail(503, -32000, 'Task store is not available');

    if (method === 'tasks/list') {
      const limit = params['limit'] ?? 50;
      if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 100) return fail(400, -32602, 'limit must be an integer from 1 to 100');
      return succeed({ tasks: this.runStore.listRuns(limit) });
    }

    const taskId = params['taskId'] ?? params['id'] ?? params['runId'];
    if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 256) return fail(400, -32602, 'taskId must be a string of 1 to 256 characters');
    if (method === 'tasks/get') {
      const stored = this.runStore.getRun(taskId);
      return stored ? succeed({ task: stored.run, steps: stored.steps, events: stored.events }) : fail(404, -32004, 'Task not found');
    }

    const status = params['status'] as RunStatus;
    if (!TERMINAL_RUN_STATUSES.includes(status)) return fail(400, -32602, `status must be one of: ${TERMINAL_RUN_STATUSES.join(', ')}`);
    const outcome = this.runStore.closeRun(taskId, status);
    if (outcome === 'missing') return fail(404, -32004, 'Task not found');
    if (outcome === 'conflict') return fail(409, -32005, 'Task already ended with a different status');
    return succeed({ ok: true, taskId, status });
  }
}
