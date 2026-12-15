import { readFileSync } from 'node:fs';
import { vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NetvisorClient, type NetvisorClientOptions } from '../src/netvisor/client.js';
import { createNetvisorGateway, type NetvisorGatewayOptions } from '../src/gateway.js';
import { createServer } from '../src/server.js';

/** A local mock of Netvisor: loopback http is allowed without the custom host switch. */
export const BASE = 'http://127.0.0.1:9';

/** Made-up connection values; none is a real id or key. */
export const CREDS = {
  partnerId: 'Fake_Partner_Id',
  partnerKey: 'PK-zq1w-ex2c-rv3t-by4n-mu5i',
  customerId: 'Fake_Customer_Id_00000000000',
  customerKey: 'CK-lp9o-ki8j-hu7g-yf6t-dr5e',
  organisationId: '1234567-8',
} as const;

export type Stub = { status?: number; xml?: string; raw?: string; headers?: Record<string, string> };

/** An OK envelope around the given inner XML. */
export const ok = (inner = '') =>
  `<Root><ResponseStatus><Status>OK</Status><TimeStamp>1.1.2026 10:00:00</TimeStamp></ResponseStatus>${inner}</Root>`;
/** A FAILED envelope with Netvisor's "CODE :: text" second status. */
export const failed = (text: string) =>
  `<Root><ResponseStatus><Status>FAILED</Status><Status>${text}</Status><TimeStamp>1.1.2026 10:00:00</TimeStamp></ResponseStatus></Root>`;

export type Route = Stub | ((url: URL, body: string | undefined) => Stub);

/**
 * A fetch stub keyed by "METHOD resource" (resource without the query string). A route can be a function of the URL
 * and body. Unknown routes answer 404 with a FAILED envelope.
 */
export function stubFetch(routes: Record<string, Route>) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const resource = url.pathname.replace(/^\//, '');
    const route = routes[`${init?.method ?? 'GET'} ${resource}`];
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const stub = typeof route === 'function' ? route(url, body) : route;
    if (!stub) {
      return new Response(failed('INVALID_DATA :: no stub'), { status: 404, headers: { 'content-type': 'text/xml; charset=utf-8' } });
    }
    return new Response(stub.raw ?? stub.xml ?? ok(), {
      status: stub.status ?? 200,
      headers: { 'content-type': 'text/xml; charset=utf-8', ...(stub.headers ?? {}) },
    });
  });
}

export const FAST = { sleep: async () => undefined, minRequestIntervalMs: 0, retryBaseDelayMs: 0 } as const;

export function makeClient(fetchImpl: unknown, options: Partial<NetvisorClientOptions> = {}) {
  return new NetvisorClient({ ...CREDS, baseUrl: BASE, fetchImpl: fetchImpl as typeof fetch, credentialEnv: {}, ...FAST, ...options });
}

export async function connect(routes: Record<string, Route> = {}) {
  const fetchImpl = stubFetch(routes);
  const server = createServer({ client: makeClient(fetchImpl) });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcpClient = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(serverTransport), mcpClient.connect(clientTransport)]);
  return { mcpClient, fetchImpl };
}

/** Options for a gateway instance; writes are on, as a host that decides per role turns them on. */
export function gatewayOptions(fetchImpl: unknown, extra: Partial<NetvisorGatewayOptions> = {}): NetvisorGatewayOptions {
  return {
    ...CREDS,
    baseUrl: BASE,
    fetchImpl: fetchImpl as typeof fetch,
    ...FAST,
    policy: { enableWrites: true, disabledTools: [] },
    ...extra,
  };
}

export function gateway(routes: Record<string, Route> = {}, extra: Partial<NetvisorGatewayOptions> = {}) {
  const fetchImpl = stubFetch(routes);
  const gw = createNetvisorGateway(gatewayOptions(fetchImpl, extra));
  return { gw, fetchImpl };
}

export function texts(result: unknown): string[] {
  return (((result as { content?: unknown }).content ?? []) as Array<{ text: string }>).map(c => c.text);
}

/** The body of the n-th POST the stub received for a resource. */
export function postedBody(fetchImpl: ReturnType<typeof stubFetch>, resource: string, n = 0): string {
  const calls = fetchImpl.mock.calls.filter(([url, init]) => init?.method === 'POST' && new URL(String(url)).pathname === `/${resource}`);
  return String(calls[n]?.[1]?.body ?? '');
}

/** Every URL the stub was called with, as "METHOD resource?query". */
export function calledUrls(fetchImpl: ReturnType<typeof stubFetch>): string[] {
  return fetchImpl.mock.calls.map(([url, init]) => {
    const u = new URL(String(url));
    return `${init?.method ?? 'GET'} ${u.pathname.slice(1)}${u.search}`;
  });
}

export function auditLines(path: string): Array<Record<string, unknown>> {
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as Record<string, unknown>);
}
