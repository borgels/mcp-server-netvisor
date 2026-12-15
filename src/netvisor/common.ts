import { z } from 'zod/v4';
import { asArray, field, textValue } from './xml.js';
import type { NetvisorAnswer } from './client.js';

/** Shared input pieces and helpers for the resource modules. */

/** A Netvisor key: a positive integer, given as a number or digits. */
export const netvisorKey = z
  .union([z.number().int().positive().max(2_147_483_647), z.string().trim().regex(/^[1-9]\d{0,9}$/)])
  .transform(value => Number(value))
  .describe('Netvisor key (the record\'s numeric id in Netvisor).');

export const isoDate = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/)
  .describe('Date, ISO 8601 (YYYY-MM-DD).');

/** An amount as a decimal string with a dot and at most two decimals ("1234.50", "-20"). */
export const amount = z
  .string()
  .trim()
  .regex(/^-?\d{1,12}(\.\d{1,2})?$/)
  .describe('Amount as a decimal string with a dot and at most two decimals, for example "1234.50".');

export const positiveAmount = z
  .string()
  .trim()
  .regex(/^\d{1,12}(\.\d{1,2})?$/)
  .refine(v => Number(v) > 0, 'must be more than zero')
  .describe('Amount as a positive decimal string with a dot and at most two decimals, for example "1234.50".');

export const vatPercent = z
  .string()
  .trim()
  .regex(/^\d{1,2}(\.\d{1,2})?$/)
  .describe('VAT percent, for example "25.5", "14", "10" or "0".');

/** Netvisor's VAT codes (accounting.dtd). */
export const VAT_CODES = [
  'NONE', 'KOOS', 'EUOS', 'EUUO', 'EUPO', '100', 'KOMY', 'EUMY', 'EUUM', 'EUPM312', 'EUPM309', 'MUUL', 'EVTO', 'EVPO',
  'RAMY', 'RAOS', 'EVRO', 'EVKV', 'KAVE', 'KOMY0', 'EVMA', 'MAAL',
] as const;
export const vatCode = z
  .enum(VAT_CODES)
  .describe('Netvisor VAT code: KOMY domestic sales, KOOS domestic purchases, NONE no VAT; see Netvisor\'s VAT code list.');

export const countryCode = z.string().trim().regex(/^[A-Z]{2}$/).describe('Country, ISO 3166-1 alpha-2 (FI, SE, ...).');

export const shortText = (max: number) => z.string().trim().min(1).max(max);

export const dimensionInput = z.strictObject({
  name: shortText(100).describe('Dimension name (the header), as in Netvisor.'),
  item: shortText(200).describe('Dimension item (the value), as in Netvisor.'),
});

export const allowDuplicate = z
  .boolean()
  .optional()
  .describe(
    'Create it even though one that looks the same exists. Only after the user has seen the existing one and asked for another.',
  );

/** The new record's key from a write's answer (Replies/InsertedDataIdentifier), as a string; null when not given. */
export function insertedKey(answer: NetvisorAnswer): string | null {
  return textValue(asArray(field(field(answer, 'Replies'), 'InsertedDataIdentifier'))[0]);
}

/** All new keys from a write's answer. */
export function insertedKeys(answer: NetvisorAnswer): string[] {
  return asArray(field(field(answer, 'Replies'), 'InsertedDataIdentifier'))
    .map(textValue)
    .filter((v): v is string => v !== null);
}

/** The answer without the response status envelope: what Netvisor said, passed on as it came. */
export function withoutStatus(answer: NetvisorAnswer): Record<string, unknown> {
  const { ResponseStatus: _status, ...rest } = answer;
  return rest;
}

/** Thrown before anything is sent: a duplicate guard or a precondition. The text is ours. */
export class RefusedBeforeSending extends Error {
  /** A machine-readable reason, from a fixed list. */
  readonly refusal: string;
  constructor(refusal: string, message: string) {
    super(`Refused (${refusal}): ${message} Nothing was sent to Netvisor.`);
    this.name = 'RefusedBeforeSending';
    this.refusal = refusal;
  }
}

/** Dimensions as Netvisor's `<dimension>` elements (name and item). */
export function dimensionNodes(dimensions: ReadonlyArray<{ name: string; item: string }> | undefined) {
  return (dimensions ?? []).map(d => ({
    name: 'dimension',
    children: [
      { name: 'dimensionname', text: d.name },
      { name: 'dimensionitem', text: d.item },
    ],
  }));
}

/** The most rows a list tool returns; more are cut off and the answer says so. */
export const LIST_LIMIT = 500;

/**
 * Caps a list. `truncated` is true when rows were cut off here, or when Netvisor returned a full page (pageSize rows)
 * and so may have more. The note says how to get the rest; nothing is left out silently.
 */
export function limitRows<T>(rows: readonly T[], how: string, max = LIST_LIMIT, pageSize?: number) {
  const truncated = rows.length > max || (pageSize !== undefined && rows.length >= pageSize);
  const kept = rows.slice(0, max);
  return {
    rows: kept,
    returned: kept.length,
    truncated,
    ...(truncated ? { truncatedNote: `There may be more than ${kept.length}. ${how}` } : {}),
  };
}
