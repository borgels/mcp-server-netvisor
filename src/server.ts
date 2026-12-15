import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { NetvisorClient, type NetvisorClientOptions } from './netvisor/client.js';
import { registerTools } from './tools/netvisor.js';
import { PACKAGE_VERSION } from './version.js';

export interface CreateServerOptions {
  client?: NetvisorClient;
  clientOptions?: NetvisorClientOptions;
}

let defaultClient: NetvisorClient | undefined;

/**
 * Process-wide client built from the environment. Sharing it means the
 * outbound concurrency limit applies across all sessions, also when a server
 * instance is created per HTTP request.
 */
export function getDefaultClient(): NetvisorClient {
  defaultClient ??= new NetvisorClient();
  return defaultClient;
}

export function createServer(options: CreateServerOptions = {}): McpServer {
  const server = new McpServer({
    name: 'netvisor',
    version: PACKAGE_VERSION,
  });

  const client =
    options.client ?? (options.clientOptions ? new NetvisorClient(options.clientOptions) : getDefaultClient());
  registerTools(server, client);

  return server;
}
