import { createHmac, randomUUID } from 'node:crypto';
import { ConfigError, readEnvBoolean, readEnvInteger, readEnvString, type Env } from '../config-env.js';
import { NetvisorHttpError, describeUrl, parseRetryAfterMs, requestIdFrom, SecretRedactor, UpstreamRedirectError } from '../errors.js';
import { USER_AGENT } from '../version.js';
import { asArray, NetvisorAnswerError, parseXml, textValue } from './xml.js';

/**
 * Netvisor's XML API. Every request is signed with a MAC over the URL and a fixed set of headers, keyed with the
 * customer's key and the partner's key (support.netvisor.fi, "API authentication"). Five values make a connection:
 * the software partner's id and key, the customer's API id and key (made by a user in Netvisor, and carrying that
 * user's rights), and the company's Business ID (Y-tunnus), sent in every request as the company context.
 */
export interface NetvisorClientOptions {
  /** The software partner's id. When omitted, read from NETVISOR_PARTNER_ID in `credentialEnv`. */
  partnerId?: string;
  /** The software partner's key. When omitted, read from NETVISOR_PARTNER_KEY in `credentialEnv`. A secret. */
  partnerKey?: string;
  /** The customer's API id (Netvisor: CustomerId or UserId). When omitted, read from NETVISOR_CUSTOMER_ID. */
  customerId?: string;
  /** The customer's API key (Netvisor: CustomerKey or UserKey). When omitted, read from NETVISOR_CUSTOMER_KEY. A secret. */
  customerKey?: string;
  /** The company's Business ID (Y-tunnus, "1234567-8"). When omitted, read from NETVISOR_ORGANISATION_ID. */
  organisationId?: string;
  /** API base URL. Default the production host; read from NETVISOR_BASE_URL when omitted. */
  baseUrl?: string;
  /** Language of Netvisor's messages and translated names: EN (default), FI or SE. Env NETVISOR_LANGUAGE. */
  language?: 'EN' | 'FI' | 'SE';
  /** The integration's name in every request (X-Netvisor-Authentication-Sender). Env NETVISOR_SENDER. */
  sender?: string;
  /**
   * Where omitted credentials are read from. Defaults to process.env for the standalone server. The gateway passes
   * `{}`, so an embedded instance only ever uses the credentials it was given.
   */
  credentialEnv?: Env;
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout covering headers and body (default 120 s as Netvisor recommends, env NETVISOR_TIMEOUT_MS). */
  timeoutMs?: number;
  /** Largest successful response body read, in bytes (default 10 MB, env NETVISOR_MAX_RESPONSE_BYTES). */
  maxResponseBytes?: number;
  /** Total attempts for reads on 429/502/503/504 and transient network errors (default 3). Writes are sent once. */
  maxAttempts?: number;
  /** Base delay of the exponential backoff between retries (default 1 s). */
  retryBaseDelayMs?: number;
  /** Total time one call may spend waiting between retries (default 20 s). */
  retryBudgetMs?: number;
  /**
   * Least time between two requests to the same company from this process (default 250 ms, env
   * NETVISOR_MIN_REQUEST_INTERVAL_MS). Requests to one company are also sent one at a time, as Netvisor asks.
   */
  minRequestIntervalMs?: number;
  /** Allow a base URL outside netvisor.fi (env NETVISOR_ALLOW_CUSTOM_BASE_URL=true). */
  allowCustomBaseUrl?: boolean;
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>;
  /** Injectable for tests: the clock used for the signed timestamps. */
  now?: () => Date;
  /** Injectable for tests: the transaction id of each request (must be new for every request). */
  transactionId?: () => string;
}

export type QueryValue = string | number | boolean | null | undefined;

/** The parsed answer: the children of `<Root>` (ResponseStatus included). */
export type NetvisorAnswer = Record<string, unknown>;

type HttpMethod = 'GET' | 'POST';

/** The production host (developer hub OpenAPI, servers). The demo/test host is https://isvapi.netvisor.fi. */
export const DEFAULT_BASE_URL = 'https://integration.netvisor.fi';

/** Hosts the keys' MAC may be sent to (exact host or any subdomain). Loopback http is allowed for local mocks. */
export const UPSTREAM_HOST_SUFFIXES: readonly string[] = ['netvisor.fi'];

/** Headers that carry a signature or an identifier; error text redaction follows them. */
export const SIGNED_HEADERS = [
  'X-Netvisor-Authentication-MAC',
  'X-Netvisor-Authentication-CustomerId',
  'X-Netvisor-Authentication-PartnerId',
] as const;

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_RESPONSE_BYTES_LIMIT = 100 * 1024 * 1024;

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);
const MAX_TIMER_MS = 2_147_483_647;

/** System error codes a network error may name: a fixed list, so no other text from a cause is ever shown. */
const SHOWN_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'CERT_HAS_EXPIRED',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

/**
 * The client as handed to tool handlers. Read-only tools get a view whose post throws (see readOnlyClient), so the
 * write gate does not depend on tool annotations alone. Every Netvisor read is a GET.
 */
export interface UpstreamClient {
  get(resource: string, query?: Record<string, QueryValue>): Promise<NetvisorAnswer>;
  post(resource: string, body?: string, query?: Record<string, QueryValue>): Promise<NetvisorAnswer>;
}

export function readOnlyClient(client: UpstreamClient, toolName: string): UpstreamClient {
  return {
    get: (resource, query) => client.get(resource, query),
    post: async () => {
      throw new Error(`Read-only tool ${toolName} attempted an upstream POST; refused.`);
    },
  };
}

/** Netvisor resource names: lowercase letters and digits ending in .nv. Never a path or a host. */
const RESOURCE = /^[a-z][a-z0-9]{1,60}\.nv$/;

/** Characters sent in a query value as they are; everything else is percent-encoded (UTF-8). */
const QUERY_SAFE = /^[A-Za-z0-9,._:-]$/;

function encodeQueryValue(value: string): string {
  let out = '';
  for (const ch of value) out += QUERY_SAFE.test(ch) ? ch : encodeURIComponent(ch);
  return out;
}

/** ISO-8859-15 (Latin-9) bytes of a string, as Netvisor's MAC asks; a character it cannot hold becomes "?". */
const LATIN9: Readonly<Record<string, number>> = {
  '€': 0xa4,
  Š: 0xa6,
  š: 0xa8,
  Ž: 0xb4,
  ž: 0xb8,
  Œ: 0xbc,
  œ: 0xbd,
  Ÿ: 0xbe,
};
const LATIN1_REPLACED = new Set([0xa4, 0xa6, 0xa8, 0xb4, 0xb8, 0xbc, 0xbd, 0xbe]);

export function latin9Bytes(value: string): Buffer {
  const bytes: number[] = [];
  for (const ch of value) {
    const mapped = LATIN9[ch];
    const code = ch.codePointAt(0) ?? 0x3f;
    if (mapped !== undefined) bytes.push(mapped);
    else if (code < 0x100 && !LATIN1_REPLACED.has(code)) bytes.push(code);
    else bytes.push(0x3f);
  }
  return Buffer.from(bytes);
}

export interface MacInput {
  url: string;
  sender: string;
  customerId: string;
  timestamp: string;
  language: string;
  organisationId: string;
  transactionId: string;
  timestampUnix: string;
  customerKey: string;
  partnerKey: string;
}

/**
 * HMAC-SHA256 over `URL&Sender&CustomerId&Timestamp&Language&OrganisationId&TransactionId&TimestampUnix&CustomerKey&
 * PartnerKey`, encoded ISO-8859-15, keyed with `CustomerKey&PartnerKey`; lowercase hex.
 */
export function netvisorMac(input: MacInput): string {
  const message = [
    input.url,
    input.sender,
    input.customerId,
    input.timestamp,
    input.language,
    input.organisationId,
    input.transactionId,
    input.timestampUnix,
    input.customerKey,
    input.partnerKey,
  ].join('&');
  return createHmac('sha256', latin9Bytes(`${input.customerKey}&${input.partnerKey}`)).update(latin9Bytes(message)).digest('hex');
}

/** "YYYY-MM-DD HH:MM:SS.mmm" in UTC, as in Netvisor's example. */
export function netvisorTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace('Z', '');
}

/** A Business ID (Y-tunnus): seven digits, a hyphen and a check digit. Other countries' ids are also taken as text. */
const ORGANISATION_ID = /^[A-Za-z0-9][A-Za-z0-9 .\-/]{2,30}$/;

// Requests to one company are sent one at a time from this process, with a least interval between them (Netvisor:
// "Send one call at a time and wait for a response before sending the next call"). These hold the queue and the time
// of the last request per company, never an answer.
const companyQueues = new Map<string, Promise<void>>(); // conformance: not an answer cache (the request queue)
const lastRequestAt = new Map<string, number>(); // conformance: not an answer cache (a time, for the rate limit)

async function inCompanyQueue<T>(
  key: string,
  minIntervalMs: number,
  sleep: (ms: number) => Promise<void>,
  work: () => Promise<T>,
): Promise<T> {
  const previous = companyQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => {
    release = resolve;
  });
  const tail = previous.then(() => mine);
  companyQueues.set(key, tail);
  await previous;
  try {
    const last = lastRequestAt.get(key);
    const wait = last === undefined ? 0 : last + minIntervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    lastRequestAt.set(key, Date.now());
    return await work();
  } finally {
    release();
    if (companyQueues.get(key) === tail) {
      companyQueues.delete(key);
    }
  }
}

/**
 * Client for Netvisor's XML API.
 *
 * Redirects are never followed. Reads are retried with backoff on throttling, gateway errors and transient network
 * failures; writes are sent exactly once, so a retry can never make two invoices. Missing credentials only fail when
 * a request is made, so the tool list can be read without them.
 *
 * Each client owns a SecretRedactor holding both keys (and the two ids); errors raised by the client, and the audit and
 * tool results of calls made through it, are redacted with it.
 */
export class NetvisorClient implements UpstreamClient {
  readonly redactor: SecretRedactor;
  private readonly partnerId?: string;
  private readonly partnerKey?: string;
  private readonly customerId?: string;
  private readonly customerKey?: string;
  readonly organisationId?: string;
  readonly baseUrl: string;
  private readonly language: 'EN' | 'FI' | 'SE';
  private readonly sender: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxResponseBytes: number;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryBudgetMs: number;
  private readonly minRequestIntervalMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => Date;
  private readonly newTransactionId: () => string;

  constructor(options: NetvisorClientOptions = {}) {
    const env = options.credentialEnv ?? process.env;
    this.partnerId = options.partnerId ?? readEnvString('NETVISOR_PARTNER_ID', env);
    this.partnerKey = options.partnerKey ?? readEnvString('NETVISOR_PARTNER_KEY', env);
    this.customerId = options.customerId ?? readEnvString('NETVISOR_CUSTOMER_ID', env);
    this.customerKey = options.customerKey ?? readEnvString('NETVISOR_CUSTOMER_KEY', env);
    this.organisationId = options.organisationId ?? readEnvString('NETVISOR_ORGANISATION_ID', env);
    if (this.organisationId !== undefined && !ORGANISATION_ID.test(this.organisationId)) {
      // The value is not quoted: it is configuration.
      throw new ConfigError('NETVISOR_ORGANISATION_ID must be the company\'s Business ID, such as 1234567-8.');
    }
    this.redactor = new SecretRedactor()
      .addSecret(this.partnerKey)
      .addSecret(this.customerKey)
      .addDerived(this.partnerId)
      .addDerived(this.customerId);
    for (const header of SIGNED_HEADERS) this.redactor.addHeader(header);
    const baseUrl = trimTrailingSlash(options.baseUrl ?? readEnvString('NETVISOR_BASE_URL', env) ?? DEFAULT_BASE_URL);
    assertSafeBaseUrl(baseUrl, options.allowCustomBaseUrl ?? readEnvBoolean('NETVISOR_ALLOW_CUSTOM_BASE_URL', false));
    this.baseUrl = baseUrl;
    const language = options.language ?? readEnvString('NETVISOR_LANGUAGE', env) ?? 'EN';
    if (language !== 'EN' && language !== 'FI' && language !== 'SE') {
      throw new ConfigError('NETVISOR_LANGUAGE must be EN, FI or SE.');
    }
    this.language = language;
    const sender = options.sender ?? readEnvString('NETVISOR_SENDER', env) ?? 'mcp-server-netvisor';
    if (!/^[A-Za-z0-9 ._-]{1,50}$/.test(sender)) {
      throw new ConfigError('NETVISOR_SENDER must be 1 to 50 letters, digits, spaces, dots, hyphens or underscores.');
    }
    this.sender = sender;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = intOption('timeoutMs', options.timeoutMs, 'NETVISOR_TIMEOUT_MS', 120_000, 1, MAX_TIMER_MS);
    this.maxResponseBytes = intOption(
      'maxResponseBytes',
      options.maxResponseBytes,
      'NETVISOR_MAX_RESPONSE_BYTES',
      DEFAULT_MAX_RESPONSE_BYTES,
      1,
      MAX_RESPONSE_BYTES_LIMIT,
    );
    this.maxAttempts = intOption('maxAttempts', options.maxAttempts, undefined, 3, 1, 10);
    this.retryBaseDelayMs = intOption('retryBaseDelayMs', options.retryBaseDelayMs, undefined, 1_000, 0, 60_000);
    this.retryBudgetMs = intOption('retryBudgetMs', options.retryBudgetMs, undefined, 20_000, 0, 600_000);
    this.minRequestIntervalMs = intOption(
      'minRequestIntervalMs',
      options.minRequestIntervalMs,
      'NETVISOR_MIN_REQUEST_INTERVAL_MS',
      250,
      0,
      60_000,
    );
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? (() => new Date());
    this.newTransactionId = options.transactionId ?? (() => randomUUID());
  }

  async get(resource: string, query?: Record<string, QueryValue>): Promise<NetvisorAnswer> {
    return this.request('GET', resource, query);
  }

  async post(resource: string, body?: string, query?: Record<string, QueryValue>): Promise<NetvisorAnswer> {
    return this.request('POST', resource, query, body);
  }

  buildUrl(resource: string, query?: Record<string, QueryValue>): string {
    if (!RESOURCE.test(resource)) {
      throw new Error('Refused: not a Netvisor resource name.');
    }
    const parts: string[] = [];
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value === undefined || value === null || value === '') continue;
      parts.push(`${encodeQueryValue(key)}=${encodeQueryValue(String(value))}`);
    }
    return `${this.baseUrl}/${resource}${parts.length ? `?${parts.join('&')}` : ''}`;
  }

  private headers(url: string): Record<string, string> {
    const missing = (
      [
        ['NETVISOR_PARTNER_ID', this.partnerId],
        ['NETVISOR_PARTNER_KEY', this.partnerKey],
        ['NETVISOR_CUSTOMER_ID', this.customerId],
        ['NETVISOR_CUSTOMER_KEY', this.customerKey],
        ['NETVISOR_ORGANISATION_ID', this.organisationId],
      ] as const
    )
      .filter(([, value]) => !value)
      .map(([name]) => name);
    if (missing.length > 0) {
      throw new Error(`Missing ${missing.join(', ')}. Set them in the MCP server environment.`);
    }
    const now = this.now();
    const timestamp = netvisorTimestamp(now);
    const timestampUnix = String(Math.floor(now.getTime() / 1000));
    const transactionId = this.newTransactionId();
    const mac = netvisorMac({
      // The decoded URL the server sees, query included (developer hub reference, MAC calculation).
      url: decodeURIComponent(url),
      sender: this.sender,
      customerId: this.customerId!,
      timestamp,
      language: this.language,
      organisationId: this.organisationId!,
      transactionId,
      timestampUnix,
      customerKey: this.customerKey!,
      partnerKey: this.partnerKey!,
    });
    return {
      Accept: 'application/xml',
      'User-Agent': USER_AGENT,
      'X-Netvisor-Authentication-Sender': this.sender,
      'X-Netvisor-Authentication-CustomerId': this.customerId!,
      'X-Netvisor-Authentication-PartnerId': this.partnerId!,
      'X-Netvisor-Authentication-Timestamp': timestamp,
      'X-Netvisor-Authentication-TimestampUnix': timestampUnix,
      'X-Netvisor-Authentication-TransactionId': transactionId,
      'X-Netvisor-Interface-Language': this.language,
      'X-Netvisor-Organisation-ID': this.organisationId!,
      'X-Netvisor-Authentication-MAC': mac,
      'X-Netvisor-Authentication-MACHashCalculationAlgorithm': 'HMACSHA256',
      'X-Netvisor-Authentication-UseHTTPResponseStatusCodes': '1',
    };
  }

  private async request(
    method: HttpMethod,
    resource: string,
    query: Record<string, QueryValue> | undefined,
    body?: string,
  ): Promise<NetvisorAnswer> {
    const url = this.buildUrl(resource, query);
    const companyKey = `${new URL(this.baseUrl).host}|${this.organisationId ?? ''}`;
    const maxAttempts = method === 'GET' ? this.maxAttempts : 1;
    let slept = 0;

    for (let attempt = 1; ; attempt += 1) {
      const canRetry = attempt < maxAttempts;
      let delayMs: number | undefined;
      const outcome = await inCompanyQueue(companyKey, this.minRequestIntervalMs, this.sleep, async () => {
        // Signed anew for every attempt: a new transaction id and timestamp each time.
        const headers = this.headers(url);
        const init: RequestInit = { method, headers };
        if (body !== undefined) {
          headers['Content-Type'] = 'text/plain; charset=utf-8';
          init.body = body;
        }
        const signal = AbortSignal.timeout(this.timeoutMs);
        let response: Response;
        try {
          response = await this.fetchImpl(url, { ...init, redirect: 'manual', signal });
        } catch (error) {
          delayMs = canRetry && isTransientNetworkError(error) ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) throw this.transportError(method, error);
          return undefined;
        }
        if (canRetry && RETRYABLE_STATUS.has(response.status)) {
          delayMs = this.retryDelay(attempt, parseRetryAfterMs(response.headers.get('retry-after')), slept);
          if (delayMs !== undefined) {
            await discardBody(response);
            return undefined;
          }
        }
        try {
          return { answer: await this.handle(method, url, response) };
        } catch (error) {
          if (isTimeoutError(error)) throw this.transportError(method, error);
          if (!isTransientNetworkError(error)) throw error;
          delayMs = canRetry ? this.retryDelay(attempt, undefined, slept) : undefined;
          if (delayMs === undefined) throw this.transportError(method, error);
          return undefined;
        }
      });
      if (outcome) return outcome.answer;
      const wait = delayMs ?? 0;
      slept += wait;
      await this.sleep(wait);
    }
  }

  private async handle(method: HttpMethod, url: string, response: Response): Promise<NetvisorAnswer> {
    if (response.status >= 300 && response.status < 400) {
      await discardBody(response);
      throw new UpstreamRedirectError(
        `Netvisor API responded with a redirect (HTTP ${response.status}) for ${method}; redirects are not followed. Check NETVISOR_BASE_URL.`,
        { status: response.status, requestId: requestIdFrom(response.headers) },
      );
    }
    const text = await readResponseText(response, this.maxResponseBytes);
    let root: NetvisorAnswer | undefined;
    try {
      root = text.trim() === '' ? undefined : parseXml(text);
    } catch {
      root = undefined;
    }
    const statuses = asArray(root?.ResponseStatus && (root.ResponseStatus as Record<string, unknown>).Status).map(textValue);
    const failed = statuses[0] === 'FAILED';
    if (!response.ok || failed) {
      // Netvisor's own text is never kept: only the code from a fixed list and our reason for a known message.
      const { code, reason } = classifyFailure(statuses.slice(1).filter((s): s is string => s !== null).join(' '));
      throw new NetvisorHttpError({
        status: response.ok ? 400 : response.status,
        url: describeUrl(url),
        retryAfter: response.headers.get('retry-after') ?? undefined,
        requestId: requestIdFrom(response.headers),
        code,
        reason,
      });
    }
    if (!root || statuses[0] !== 'OK') {
      throw new NetvisorAnswerError();
    }
    return root;
  }

  private retryDelay(attempt: number, retryAfterMs: number | undefined, slept: number): number | undefined {
    const backoff = this.retryBaseDelayMs * 2 ** (attempt - 1) + Math.random() * this.retryBaseDelayMs;
    const delay = Math.max(backoff, retryAfterMs ?? 0);
    return slept + delay > this.retryBudgetMs ? undefined : delay;
  }

  private transportError(method: HttpMethod, error: unknown): Error {
    if (isTimeoutError(error)) {
      const change =
        method === 'GET'
          ? ''
          : ' The change may have been carried out in Netvisor: check it (list or get the record) before you repeat it.';
      return new Error(this.redactor.redact(`Netvisor API request timed out after ${this.timeoutMs} ms (${method}).${change}`));
    }
    const code = (error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code : undefined) ?? undefined;
    const shown = typeof code === 'string' && SHOWN_NETWORK_CODES.has(code) ? ` (${code})` : '';
    const maybe = method === 'GET' ? '' : ' The change may have been carried out: check before you repeat it.';
    return new Error(this.redactor.redact(`Network error calling the Netvisor API (${method})${shown}.${maybe}`), { cause: error });
  }
}

/** Netvisor's error codes (support.netvisor.fi, "Netvisor API in general"): the only codes ever passed on. */
export const NETVISOR_ERROR_CODES = [
  'AUTHENTICATION_FAILED',
  'INVALID_DATA',
  'INVALID_DATA_SIZE',
  'DUPLICATE_DATA',
  'REQUEST_NOT_UNIQUE',
  'PERIOD_LOCK',
  'SERVICE_ACCESS_ERROR',
  'SYSTEM_MAINTENANCE',
  'TECHNICAL_ERROR',
  'DATA_FINALIZATION_ERROR',
] as const;
export type NetvisorErrorCode = (typeof NETVISOR_ERROR_CODES)[number];

/** Our reasons for Netvisor's known messages, matched on Netvisor's English text; nothing else of it is kept. */
export type NetvisorFailureReason =
  | 'keys_invalid'
  | 'partner_not_found'
  | 'company_not_found'
  | 'resource_not_allowed'
  | 'uri_invalid'
  | 'request_not_unique'
  | 'period_locked'
  | 'not_found'
  | 'already_exists'
  | 'xml_invalid'
  | 'vat_missing'
  | 'account_not_found'
  | 'not_in_circulation'
  | 'other_customer';

const REASONS: ReadonlyArray<readonly [RegExp, NetvisorFailureReason]> = [
  [/Integration keys are not valid/i, 'keys_invalid'],
  [/Integration partner not found/i, 'partner_not_found'],
  [/Company not found or no access/i, 'company_not_found'],
  [/restricted access to the interface resource/i, 'resource_not_allowed'],
  [/URI method is not valid/i, 'uri_invalid'],
  [/REQUEST_NOT_UNIQUE/, 'request_not_unique'],
  [/locked period|PERIOD_LOCK/i, 'period_locked'],
  [/no right to factually verify|no right to (?:accept|approve)/i, 'not_in_circulation'],
  [/belongs to the customer/i, 'other_customer'],
  [/Account not found/i, 'account_not_found'],
  [/not found/i, 'not_found'],
  [/already (?:in use|exists)|DUPLICATE_DATA/i, 'already_exists'],
  [/validation failed|Could not validate xml/i, 'xml_invalid'],
  [/VAT code cannot be retrieved/i, 'vat_missing'],
];

/** The code and our reason from Netvisor's failure text. */
export function classifyFailure(text: string): { code?: NetvisorErrorCode; reason?: NetvisorFailureReason } {
  const code = NETVISOR_ERROR_CODES.find(c => new RegExp(`(^|\\W)${c}(\\W|$)`).test(text));
  const reason = REASONS.find(([pattern]) => pattern.test(text))?.[1];
  return { ...(code ? { code } : {}), ...(reason ? { reason } : {}) };
}

function intOption(
  optionName: string,
  value: number | undefined,
  envName: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (value !== undefined) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new ConfigError(`${optionName} must be an integer between ${min} and ${max}.`);
    }
    return value;
  }
  return envName ? readEnvInteger(envName, fallback, { min, max }) : fallback;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  return causeCodes(error.cause).some(code => TRANSIENT_NETWORK_CODES.has(code));
}

function causeCodes(cause: unknown, depth = 0): string[] {
  if (typeof cause !== 'object' || cause === null || depth > 3) return [];
  const codes: string[] = [];
  const { code, errors, cause: inner } = cause as { code?: unknown; errors?: unknown; cause?: unknown };
  if (typeof code === 'string') codes.push(code);
  if (Array.isArray(errors)) for (const entry of errors) codes.push(...causeCodes(entry, depth + 1));
  codes.push(...causeCodes(inner, depth + 1));
  return codes;
}

async function readUpTo(response: Response, limit: number): Promise<{ bytes: Uint8Array; exceeded: boolean }> {
  if (!response.body) return { bytes: new Uint8Array(0), exceeded: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (total + value.byteLength > limit) {
      chunks.push(value.subarray(0, limit - total));
      total = limit;
      exceeded = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, exceeded };
}

async function discardBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // ignore
  }
}

/** The charset of the answer: from Content-Type, else from the XML declaration, else UTF-8. */
function charsetOf(response: Response, head: Uint8Array): string {
  const fromHeader = /charset=([\w-]+)/i.exec(response.headers.get('content-type') ?? '')?.[1];
  const declared = /encoding=["']([\w-]+)["']/i.exec(new TextDecoder('latin1').decode(head.subarray(0, 200)))?.[1];
  const charset = (fromHeader ?? declared ?? 'utf-8').toLowerCase();
  return ['utf-8', 'utf8', 'iso-8859-1', 'iso-8859-15', 'windows-1252', 'latin1'].includes(charset) ? charset : 'utf-8';
}

async function readResponseText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(response);
    throw new Error(`Netvisor API response of ${declared} bytes exceeds the ${maxBytes} byte limit (NETVISOR_MAX_RESPONSE_BYTES).`);
  }
  let read: { bytes: Uint8Array; exceeded: boolean };
  try {
    read = await readUpTo(response, maxBytes);
  } catch (error) {
    if (isTimeoutError(error) || isTransientNetworkError(error)) throw error;
    throw new Error('The Netvisor API response could not be read.');
  }
  if (read.exceeded) {
    throw new Error(`Netvisor API response exceeds the ${maxBytes} byte limit (NETVISOR_MAX_RESPONSE_BYTES).`);
  }
  try {
    return new TextDecoder(charsetOf(response, read.bytes)).decode(read.bytes);
  } catch {
    throw new Error('The Netvisor API response could not be read.');
  }
}

function trimTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

function assertSafeBaseUrl(baseUrl: string, allowCustomHost: boolean): void {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new ConfigError('NETVISOR_BASE_URL is not a valid URL.');
  }
  if (parsed.username || parsed.password || baseUrl.includes('?') || baseUrl.includes('#') || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new ConfigError('NETVISOR_BASE_URL must be a bare origin, such as https://integration.netvisor.fi.');
  }
  if (isLocalHost(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) return;
  if (parsed.protocol !== 'https:') {
    throw new ConfigError('Refusing to sign requests over a scheme other than https://. Use https:// (loopback http:// is allowed for local mocks).');
  }
  const host = parsed.hostname.toLowerCase();
  if (allowCustomHost || UPSTREAM_HOST_SUFFIXES.some(suffix => host === suffix || host.endsWith(`.${suffix}`))) return;
  throw new ConfigError(
    `Refusing to send signed requests to that host: NETVISOR_BASE_URL must be on ${UPSTREAM_HOST_SUFFIXES.join(', ')}. ` +
      'Set NETVISOR_ALLOW_CUSTOM_BASE_URL=true to allow another host.',
  );
}

function isLocalHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}
