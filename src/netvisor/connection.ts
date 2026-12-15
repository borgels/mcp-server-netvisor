import { z } from 'zod/v4';
import { NetvisorHttpError } from '../errors.js';
import type { UpstreamClient } from './client.js';
import { todayInFinland } from './values.js';

/**
 * The connection check: a few small reads of the resources the everyday tools need, so a connection that cannot work
 * says why. Nothing from Netvisor's answers is passed on but whether each read worked.
 */

export const CONNECTION_REASONS = [
  'keys_invalid',
  'partner_not_found',
  'company_not_found',
  'resource_not_allowed',
  'uri_invalid',
  'company_gone',
  'unavailable',
  'failed',
] as const;
export type ConnectionReason = (typeof CONNECTION_REASONS)[number];

/** The resources checked, and the tools that need them. */
export const CHECKED_RESOURCES = [
  'customerlist.nv',
  'salesinvoicelist.nv',
  'purchaseinvoicelist.nv',
  'accountingledger.nv',
  'accountingperiodlist.nv',
] as const;

export const connectionOutputShape = {
  connected: z.boolean().describe('True when Netvisor accepted the API identifiers for the company.'),
  reason: z.enum(CONNECTION_REASONS).nullable().describe('Why it does not work, when connected is false.'),
  message: z.string().describe('What to do, in plain words.'),
  resources: z
    .array(z.strictObject({ resource: z.string(), allowed: z.boolean() }))
    .describe('Each checked resource and whether the company allows this integration to use it.'),
  missingResources: z
    .array(z.string())
    .describe('Resources the company has not allowed for this integration (Interface resource access rights).'),
};

const MESSAGES: Record<ConnectionReason | 'ok' | 'partial', string> = {
  ok: 'Netvisor accepted the API identifiers for the company.',
  partial:
    'Netvisor accepted the API identifiers, but the company has not allowed this integration for some resources. An administrator can allow them in Netvisor under Company menu > Interface resource access rights.',
  keys_invalid:
    'Netvisor did not accept the API identifiers: the key is wrong, or the user who made them is no longer active. Make new API identifiers in Netvisor and connect again.',
  partner_not_found: 'Netvisor did not recognise the software partner. This is a setup error at the integration, not at the company.',
  company_not_found:
    'Netvisor did not find the company, or the API identifiers have no access to it. Check the Business ID, and that the user who made the identifiers has access to the company.',
  resource_not_allowed:
    'The company has not allowed this integration in Netvisor. An administrator can allow it under Company menu > Interface resource access rights. Netvisor\'s API also needs a package with the Web Service Interface (Professional, Premium or Palkat).',
  uri_invalid: 'Netvisor could not verify the signature of the request. Check the API identifiers.',
  company_gone: 'The company is no longer active in Netvisor.',
  unavailable: 'Netvisor did not answer. Try again in a moment.',
  failed: 'The check could not reach Netvisor. Try again in a moment.',
};

function reasonOf(error: unknown): ConnectionReason | 'not_allowed' {
  if (error instanceof NetvisorHttpError) {
    if (error.reason === 'resource_not_allowed') return 'not_allowed';
    if (error.reason === 'keys_invalid' || error.reason === 'partner_not_found' || error.reason === 'company_not_found' || error.reason === 'uri_invalid') {
      return error.reason;
    }
    if (error.status === 410) return 'company_gone';
    if (error.status === 403 || error.code === 'SERVICE_ACCESS_ERROR') return 'not_allowed';
    if (error.status === 401 || error.code === 'AUTHENTICATION_FAILED') return 'keys_invalid';
    if (error.status >= 500 || error.status === 429 || error.code === 'SYSTEM_MAINTENANCE') return 'unavailable';
    return 'failed';
  }
  return 'failed';
}

export async function checkConnection(client: UpstreamClient) {
  const today = todayInFinland();
  const queries: Record<(typeof CHECKED_RESOURCES)[number], Record<string, string>> = {
    'customerlist.nv': { changedsince: today },
    'salesinvoicelist.nv': { begininvoicedate: today, endinvoicedate: today },
    'purchaseinvoicelist.nv': { begininvoicedate: today, endinvoicedate: today },
    'accountingledger.nv': { startdate: today, enddate: today },
    'accountingperiodlist.nv': {},
  };
  const resources: Array<{ resource: string; allowed: boolean }> = [];
  for (const resource of CHECKED_RESOURCES) {
    try {
      await client.get(resource, queries[resource]);
      resources.push({ resource, allowed: true });
    } catch (error) {
      const reason = reasonOf(error);
      if (reason !== 'not_allowed') {
        // Anything but a missing right is about the whole connection: stop at the first.
        return { connected: false, reason, message: MESSAGES[reason], resources, missingResources: [] };
      }
      resources.push({ resource, allowed: false });
    }
  }
  const missingResources = resources.filter(r => !r.allowed).map(r => r.resource);
  if (missingResources.length === resources.length) {
    return { connected: false, reason: 'resource_not_allowed' as const, message: MESSAGES.resource_not_allowed, resources, missingResources };
  }
  return {
    connected: true,
    reason: null,
    message: missingResources.length ? MESSAGES.partial : MESSAGES.ok,
    resources,
    missingResources,
  };
}
