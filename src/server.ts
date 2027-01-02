import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { MCPServerDiscovery } from './core/discovery.js';
import { SmartRouteOptimizer } from './core/optimizer.js';
import { TimeManager } from './managers/time-manager.js';
import { PromptRegistry } from './prompts/prompt-registry.js';
import { AwesomeCopilotIntegration } from './integrations/awesome-copilot-integration.js';
import { WorkflowOrchestrator, type MCPTransport } from './managers/workflow-orchestrator.js';
import { LLMManager } from './managers/llm-manager.js';

import { allTools, advertisedTools } from './tools/tool-registry.js';
import { passiveRefusal } from './config/orchestrator-mode.js';
import { chainingResources } from './resources/resource-definitions.js';
import { ResourceHandlers } from './resources/resource-handlers.js';
import { RequestHandlers } from './handlers/request-handlers.js';
import { HttpAdapter } from './transport/http-adapter.js';
import { RunStore } from './agent/run-store.js';
import { MCP_SERVER_VERSION } from './version.js';

const LOCAL_SERVERS = new Set(['local', 'hela-mitosis', 'mitosis', 'chaining-mcp', 'chaining-mcp-server']);
const LOCAL_CELL = 'hela-mitosis';
const LOCAL_TOOLS = new Set(allTools.map(tool => tool.name));
const NON_REENTRANT = new Set(['workflow_orchestrator', 'agent_run']);

export class ChainingMCPServer {
  private server: Server;
  private discovery: MCPServerDiscovery;
  private optimizer: SmartRouteOptimizer;
  private timeManager: TimeManager;
  private promptRegistry: PromptRegistry;
  private awesomeCopilotIntegration: AwesomeCopilotIntegration;
  private workflowOrchestrator: WorkflowOrchestrator;
  private llmManager: LLMManager;
  private resourceHandlers: ResourceHandlers;
  private requestHandlers: RequestHandlers;
  private runStore: RunStore;
  private httpAdapter?: HttpAdapter;
  private isInitialized: boolean = false;

  constructor({ runtimeTransport }: { runtimeTransport?: MCPTransport } = {}) {
    // Initialize core services
    this.discovery = new MCPServerDiscovery();
    this.optimizer = new SmartRouteOptimizer();
    this.timeManager = new TimeManager();
    this.promptRegistry = new PromptRegistry();
    this.awesomeCopilotIntegration = new AwesomeCopilotIntegration();
    this.workflowOrchestrator = new WorkflowOrchestrator();
    this.llmManager = new LLMManager();

    // Initialize handlers
    this.resourceHandlers = new ResourceHandlers(
      this.discovery,
      this.promptRegistry,
      this.awesomeCopilotIntegration,
      this.workflowOrchestrator,
      this.llmManager
    );

    this.requestHandlers = new RequestHandlers(
      this.discovery,
      this.optimizer,
      this.timeManager,
      this.promptRegistry,
      this.awesomeCopilotIntegration,
      this.workflowOrchestrator,
      this.llmManager
    );

    this.workflowOrchestrator.setTransport(async (server, name, parameters, signal) => {
      if (NON_REENTRANT.has(name)) {
        throw new Error(`tool '${name}' is not re-entrant inside workflows`);
      }
      if (server !== LOCAL_CELL) {
        if (!runtimeTransport) throw new Error(`No runtime transport bound for server '${server}': HELA_RUNTIME_URL is not set. The HeLa runtime sets it when it hosts Mitosis (hela-runtime >= 1.4.3); when running Mitosis standalone, set it to the runtime's Streamable HTTP endpoint (e.g. http://127.0.0.1:8787/mcp) so cross-cell steps can run`);
        return runtimeTransport(server, name, parameters, signal);
      }
      if (!LOCAL_TOOLS.has(name)) throw new Error(`Unknown tool: ${name}`);
      return this.requestHandlers.handleToolCall(name, parameters, signal);
    }, (serverName, toolName) => this.resolveTarget(serverName, toolName));

    this.runStore = new RunStore();
    this.workflowOrchestrator.attachRunStore(this.runStore);

    // Initialize MCP server
    this.server = this.createMcpServer();
  }

  /** Canonical cell and tool of a request, before policy and transport see it. */
  private resolveTarget(serverName: string, toolName: string): { server: string; tool: string } {
    const owner = serverName === 'local' ? this.ownerOfTool(toolName) : undefined;
    if (owner) return { server: owner.server, tool: owner.name };
    const server = LOCAL_SERVERS.has(serverName) ? LOCAL_CELL : serverName;
    const prefix = `${server.replace(/-/g, '_')}_`;
    return { server, tool: toolName.startsWith(prefix) ? toolName.slice(prefix.length) : toolName };
  }

  /**
   * The agent loop and sequentialthinking address tools by name only. Find the
   * cell that owns a non-local one in the discovered catalog.
   */
  private ownerOfTool(toolName: string): { server: string; name: string } | undefined {
    const bare = toolName.replace(/^hela_mitosis_/, '');
    if (LOCAL_TOOLS.has(bare)) return undefined;
    const owners = this.discovery.getTools().filter(t => !LOCAL_SERVERS.has(t.serverName)
      && (t.name === toolName || `${t.serverName.replace(/-/g, '_')}_${t.name}` === toolName));
    if (owners.length > 1) throw new Error(`Tool '${toolName}' exists on several cells (${owners.map(t => t.serverName).join(', ')}); use the cell-prefixed name`);
    return owners[0] && { server: owners[0].serverName, name: owners[0].name };
  }

  public createMcpServer(): Server {
    const server = new Server(
      {
        name: 'chaining-mcp-server',
        version: MCP_SERVER_VERSION,
      },
      {
        capabilities: {
          tools: {},
          resources: {},
        },
      }
    );

    this.setupHandlers(server);
    return server;
  }

  private setupHandlers(server: Server = this.server): void {
    // List tools handler
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: advertisedTools(),
      };
    });

    // Call tool handler
    server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
      const { name, arguments: args } = request.params;

      // Before initialization: an omitted tool must not trigger discovery or any other side effect.
      const refusal = passiveRefusal(name);
      if (refusal) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(refusal, null, 2) }] };
      }

      try {
        await this.ensureInitialized();

        const result = await this.requestHandlers.handleToolCall(name, args, signal);
        // A handler that reports ok:false is a failure, even though it returned a
        // structured body instead of throwing; the MCP envelope must say so.
        const failed = typeof result === 'object' && result !== null && (result as { ok?: unknown }).ok === false;
        return {
          ...(failed ? { isError: true } : {}),
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        const errorMessage = this.formatErrorMessage(error, name, args);
        return {
          content: [
            {
              type: 'text',
              text: errorMessage,
            },
          ],
          isError: true,
        };
      }
    });

    // List resources handler
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      return {
        resources: chainingResources,
      };
    });

    // Read resource handler
    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri } = request.params;

      try {
        await this.ensureInitialized();

        const result = await this.resourceHandlers.handleReadResource(uri);
        return {
          contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          contents: [{
            uri,
            mimeType: 'application/json',
            text: JSON.stringify({ error: error instanceof Error ? error.message : 'Unknown error' }, null, 2)
          }],
          isError: true,
        };
      }
    });
  }

  /**
   * Format error messages with enhanced information and suggestions
   */
  private formatErrorMessage(error: unknown, toolName: string, args: any): string {
    const errorMessage = error instanceof Error ? error.message : String(error);
    return `Tool execution failed for '${toolName}': ${errorMessage}`;
  }

  /**
   * Ensure the server is initialized with robust error handling
   */
  private async ensureInitialized(): Promise<void> {
    if (!this.isInitialized) {
      try {
        console.error('Initializing chaining MCP server...');

        await this.discovery.discoverServers();
        console.error(`Discovered ${this.discovery.getServers().length} MCP servers`);

        await this.discovery.analyzeTools();
        console.error(`Analyzed ${this.discovery.getTools().length} tools`);

        this.optimizer.setTools(this.discovery.getTools());

        this.isInitialized = true;
        console.error('Chaining MCP server initialization completed successfully');
      } catch (error) {
        console.error('Failed to initialize chaining MCP server:', error);
        // Don't throw error - allow server to continue with limited functionality
      }
    }
  }

  /**
   * Start the server (stdio by default, http opt-in)
   */
  async start(options: { transport?: 'stdio' | 'http'; port?: number; host?: string } = {}): Promise<void> {
    const transportMode = options.transport || (process.env.MCP_TRANSPORT === 'http' ? 'http' : 'stdio');
    if (transportMode === 'http') {
      this.httpAdapter = new HttpAdapter(() => this.createMcpServer(), { port: options.port, host: options.host, runStore: this.runStore });
      await this.httpAdapter.start();
    } else {
      const transport = new StdioServerTransport();
      await this.server.connect(transport);
      console.error('Chaining MCP Server started and running on stdio');
    }
  }

  /**
   * Stop the server gracefully
   */
  async stop(): Promise<void> {
    if (this.httpAdapter) {
      await this.httpAdapter.close();
    }
    this.runStore.close();
  }
}
