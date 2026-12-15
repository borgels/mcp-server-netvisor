import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  allowDuplicate,
  amount,
  dimensionInput,
  dimensionNodes,
  insertedKey,
  isoDate,
  netvisorKey,
  RefusedBeforeSending,
  shortText,
  vatCode,
  vatPercent,
  limitRows,
  withoutStatus,
} from './common.js';
import { addDays, fromCents, nvDate, nvDecimal, toCents, toNvAmount } from './values.js';
import { asArray, el, field, group, textField, textValue, xmlDocument, type XmlNode } from './xml.js';

/** Vouchers, the chart of accounts, balances and the company's accounting periods. */

const accountNumber = z.string().regex(/^\d{1,10}$/).describe('Account number in the chart of accounts.');

export const listVouchersShape = {
  fromDate: isoDate.describe('Voucher date from, inclusive.'),
  toDate: isoDate.describe('Voucher date to, inclusive.'),
  accountFrom: accountNumber.optional().describe('Only lines on accounts from this number.'),
  accountTo: accountNumber.optional().describe('Only lines on accounts up to this number.'),
  voucherTypeNetvisorKey: netvisorKey.optional().describe('Only this voucher type (netvisor_list_voucher_types).'),
  includeInvalidated: z.boolean().optional().describe('Also invalidated and deleted vouchers.'),
};

export function checkDateRange(input: Record<string, unknown>): string | undefined {
  const from = input.fromDate as string | undefined;
  const to = input.toDate as string | undefined;
  if (from && to && to < from) return 'toDate is before fromDate.';
  if (from && to && Date.parse(to) - Date.parse(from) > 2 * 366 * 86_400_000) return 'The range may be at most two years.';
  return undefined;
}

export interface VoucherLine {
  netvisorKey: string | null;
  account: string | null;
  amount: string | null;
  vatPercent: string | null;
  vatCode: string | null;
  description: string | null;
  dimensions: Array<{ name: string | null; item: string | null }>;
}

export interface Voucher {
  netvisorKey: string | null;
  number: string | null;
  date: string | null;
  description: string | null;
  voucherType: string | null;
  status: string | null;
  lines: VoucherLine[];
}

export function voucherOf(raw: unknown): Voucher {
  return {
    netvisorKey: textField(raw, 'NetvisorKey'),
    number: textField(raw, 'VoucherNumber'),
    date: nvDate(textField(raw, 'VoucherDate')),
    description: textField(raw, 'VoucherDescription'),
    voucherType: textValue(field(raw, 'VoucherClass')),
    status: textField(raw, 'Status'),
    lines: asArray(field(raw, 'VoucherLine')).map(line => ({
      netvisorKey: textField(line, 'NetvisorKey'),
      account: textField(line, 'AccountNumber'),
      amount: nvDecimal(textField(line, 'LineSum')),
      vatPercent: nvDecimal(textField(line, 'VatPercent')),
      vatCode: textField(line, 'VatCode'),
      description: textField(line, 'Description'),
      dimensions: asArray(field(line, 'Dimension')).map(d => ({ name: textField(d, 'DimensionName'), item: textField(d, 'DimensionItem') })),
    })),
  };
}

export type ListVouchersInput = {
  fromDate: string;
  toDate: string;
  accountFrom?: string;
  accountTo?: string;
  voucherTypeNetvisorKey?: number;
  includeInvalidated?: boolean;
};

export async function voucherRows(client: UpstreamClient, input: ListVouchersInput): Promise<Voucher[]> {
  const answer = await client.get('accountingledger.nv', {
    startdate: input.fromDate,
    enddate: input.toDate,
    accountnumberstart: input.accountFrom,
    accountnumberend: input.accountTo,
    vouchertype: input.voucherTypeNetvisorKey,
    voucherstatus: input.includeInvalidated ? 1 : undefined,
  });
  return asArray(field(field(answer, 'Vouchers'), 'Voucher')).map(voucherOf);
}

export async function listVouchers(client: UpstreamClient, input: ListVouchersInput) {
  const vouchers = await voucherRows(client, input);
  const { rows, ...limit } = limitRows(vouchers, 'Narrow the dates or the accounts, or use netvisor_find_vouchers.');
  return { currency: 'EUR', amountsNote: 'Line amounts: debit positive, credit negative.', vouchers: rows, count: rows.length, ...limit };
}

export const findVouchersShape = {
  fromDate: isoDate.describe('Search from this voucher date.'),
  toDate: isoDate.describe('Search to this voucher date.'),
  text: shortText(100).optional().describe('Words in the voucher or line description (case-insensitive).'),
  amount: amount.optional().describe('A line or voucher amount to look for, either sign ("1240.00").'),
  account: accountNumber.optional().describe('Only vouchers with a line on this account.'),
  voucherNumber: z.string().regex(/^\d{1,9}$/).optional(),
};

/** Finding "the voucher for X": a date range read once, filtered here by text, amount, account or number. */
export async function findVouchers(
  client: UpstreamClient,
  input: { fromDate: string; toDate: string; text?: string; amount?: string; account?: string; voucherNumber?: string },
) {
  const vouchers = await voucherRows(client, {
    fromDate: input.fromDate,
    toDate: input.toDate,
    ...(input.account ? { accountFrom: input.account, accountTo: input.account } : {}),
  });
  const words = (input.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = input.amount ? toCents(input.amount) : null;
  const abs = (c: bigint | null) => (c === null ? null : c < 0n ? -c : c);
  const matches = vouchers.filter(v => {
    if (input.voucherNumber && v.number !== input.voucherNumber) return false;
    if (words.length) {
      const hay = [v.description, ...v.lines.map(l => l.description)].join(' ').toLowerCase();
      if (!words.every(w => hay.includes(w))) return false;
    }
    if (wanted !== null) {
      const amounts = v.lines.map(l => abs(toCents(l.amount)));
      const debit = v.lines.reduce((sum, l) => sum + ((toCents(l.amount) ?? 0n) > 0n ? (toCents(l.amount) ?? 0n) : 0n), 0n);
      if (!amounts.includes(abs(wanted)) && debit !== abs(wanted)) return false;
    }
    return true;
  });
  return { currency: 'EUR', searched: vouchers.length, vouchers: matches.slice(0, 100), count: matches.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Creating a voucher

export const voucherLine = z.strictObject({
  account: accountNumber,
  amount: amount.describe('Line amount: debit positive, credit negative. The lines must add up to zero.'),
  vatPercent: vatPercent.optional().describe('VAT percent; default 0.'),
  vatCode: vatCode.optional().describe('VAT code; default NONE.'),
  description: shortText(255).optional(),
  dimensions: z.array(dimensionInput).max(10).optional(),
});

export const createVoucherShape = {
  date: isoDate.describe('Voucher date. It must be in an open accounting period.'),
  voucherType: shortText(150).describe('Voucher type name or abbreviation, as in netvisor_list_voucher_types (for example "Muistiotosite").'),
  description: shortText(255).describe('What the voucher is for.'),
  amountsInclude: z
    .enum(['gross', 'net'])
    .optional()
    .describe('gross (default): the line amounts include VAT and Netvisor splits the VAT out; net: VAT is added.'),
  lines: z.array(voucherLine).min(2).max(200),
  allowDuplicate,
};

export function checkVoucher(input: Record<string, unknown>): string | undefined {
  const lines = (input.lines as Array<{ amount: string }> | undefined) ?? [];
  const total = lines.reduce((sum, l) => sum + (toCents(l.amount) ?? 0n), 0n);
  return total === 0n ? undefined : `The lines must add up to zero (debit positive, credit negative); they add up to ${fromCents(total)}.`;
}

type VoucherInput = {
  date: string;
  voucherType: string;
  description: string;
  amountsInclude?: 'gross' | 'net';
  lines: Array<{ account: string; amount: string; vatPercent?: string; vatCode?: string; description?: string; dimensions?: Array<{ name: string; item: string }> }>;
  allowDuplicate?: boolean;
};

/**
 * accounting.dtd, in its order. Netvisor has no idempotency key: a voucher on the same date with the same description
 * and the same line amounts refuses the call, so a repeated call does not post twice.
 */
export async function createVoucher(client: UpstreamClient, input: VoucherInput) {
  // Netvisor takes the voucher type by its name only; an abbreviation ("T") is turned into the name, read right before.
  const types = (await listVoucherTypes(client)).voucherTypes as Array<{ abbreviation: string | null; name: string | null }>;
  const wantedType = input.voucherType.trim().toLowerCase();
  const type = types.find(t => t.name?.toLowerCase() === wantedType) ?? types.find(t => t.abbreviation?.toLowerCase() === wantedType);
  if (!type?.name) {
    throw new RefusedBeforeSending('unknown_voucher_type', `no voucher type named "${input.voucherType}"; see netvisor_list_voucher_types.`);
  }
  const voucherClass = type.name;
  if (!input.allowDuplicate) {
    const sameDay = await voucherRows(client, { fromDate: input.date, toDate: input.date });
    const wanted = input.lines.map(l => toCents(nvDecimal(l.amount))).sort().join(',');
    const same = sameDay.find(
      v =>
        (v.description ?? '').trim().toLowerCase() === input.description.trim().toLowerCase() &&
        v.lines.map(l => toCents(l.amount)).sort().join(',') === wanted,
    );
    if (same) {
      throw new RefusedBeforeSending(
        'possible_duplicate',
        `a voucher on that date with the same description and amounts already exists (Netvisor key ${same.netvisorKey}, number ${same.number}). Repeat with allowDuplicate only if the user wants another.`,
      );
    }
  }
  const lines: XmlNode[] = input.lines.map(line => ({
    name: 'voucherline',
    children: [
      el('linesum', toNvAmount(line.amount), { type: input.amountsInclude ?? 'gross' }),
      el('description', line.description),
      el('accountnumber', line.account),
      el('vatpercent', line.vatPercent ?? '0', { vatcode: line.vatCode ?? 'NONE' }),
      ...dimensionNodes(line.dimensions),
    ].filter((n): n is XmlNode => Boolean(n)),
  }));
  const answer = await client.post(
    'accounting.nv',
    xmlDocument(
      group('voucher', [
        el('calculationmode', input.amountsInclude ?? 'gross'),
        el('voucherdate', input.date, { format: 'ansi' }),
        el('description', input.description),
        el('voucherclass', voucherClass),
        ...lines,
      ]),
    ),
  );
  return { created: true, netvisorKey: insertedKey(answer), date: input.date, lines: input.lines.length };
}

// ---------------------------------------------------------------------------------------------------------------
// Chart of accounts, balances, periods and lists

export const listAccountsShape = {
  includeInactive: z.boolean().optional().describe('Also inactive accounts.'),
  includeGroups: z.boolean().optional().describe('Also the account groups (headings) of the chart.'),
};

export async function listAccounts(client: UpstreamClient, input: { includeInactive?: boolean; includeGroups?: boolean }) {
  const answer = await client.get('accountlist.nv');
  const list = field(answer, 'AccountList');
  const accounts = asArray(field(field(list, 'Accounts'), 'Account'))
    .map(a => ({
      netvisorKey: textField(a, 'NetvisorKey'),
      number: textField(a, 'Number'),
      name: textField(a, 'Name'),
      type: textField(a, 'AccountType'),
      parentNetvisorKey: textField(a, 'FatherNetvisorKey'),
      active: textField(a, 'IsActive') !== '0',
    }))
    .filter(a => (input.includeGroups || a.type !== 'accountgroup') && (input.includeInactive || a.active));
  const { rows, ...limit } = limitRows(accounts, 'Leave out inactive accounts and account groups.', 2000);
  return { defaultAccounts: field(list, 'CompanyDefaultAccounts') ?? null, accounts: rows, count: rows.length, ...limit };
}

export const getAccountBalancesShape = {
  dates: z.array(isoDate).min(1).max(24).describe('Dates to read the balances on (end of day).'),
  accountFrom: accountNumber.optional().describe('Only accounts from this number.'),
  accountTo: accountNumber.optional().describe('Only accounts up to this number.'),
  includeZero: z.boolean().optional().describe('Also accounts whose balance is zero on every date.'),
};

export async function getAccountBalances(
  client: UpstreamClient,
  input: { dates: string[]; accountFrom?: string; accountTo?: string; includeZero?: boolean },
) {
  const dates = [...new Set(input.dates)].sort();
  const answer = await client.get('accountbalance.nv', { balancedates: dates.join(',') });
  const from = input.accountFrom ? Number(input.accountFrom) : -Infinity;
  const to = input.accountTo ? Number(input.accountTo) : Infinity;
  const accounts = asArray(field(field(answer, 'AccountBalances'), 'Account'))
    .map(a => ({
      number: textField(a, 'Number'),
      name: textField(a, 'Name'),
      balances: asArray(field(a, 'AccountBalance')).map(b => ({
        date: nvDate(textField(b, 'Date')),
        debit: nvDecimal(textField(b, 'Debet')),
        credit: nvDecimal(textField(b, 'Kredit')),
        balance: nvDecimal(textField(b, 'Balance')),
      })),
    }))
    .filter(a => {
      const n = Number(a.number);
      return n >= from && n <= to && (input.includeZero || a.balances.some(b => b.balance !== null && toCents(b.balance) !== 0n));
    });
  return { currency: 'EUR', dates, accounts, count: accounts.length };
}

export interface AccountingPeriod {
  netvisorKey: string | null;
  name: string | null;
  begin: string | null;
  end: string | null;
}

export async function accountingPeriods(client: UpstreamClient): Promise<{ periods: AccountingPeriod[]; locks: Record<string, string | null> }> {
  const answer = await client.get('accountingperiodlist.nv');
  const list = field(answer, 'AccountingPeriodList');
  const locks = field(list, 'PeriodLockInformation');
  const periods = asArray(field(list, 'Period'))
    .map(p => ({
      netvisorKey: textField(p, 'NetvisorKey'),
      name: textField(p, 'Name'),
      begin: nvDate(field(p, 'BeginDate')),
      end: nvDate(field(p, 'EndDate')),
    }))
    .sort((a, b) => (a.begin ?? '').localeCompare(b.begin ?? ''));
  return {
    periods,
    locks: {
      accountingLockedUntil: nvDate(field(locks, 'AccountingPeriodLockDate')),
      vatLockedUntil: nvDate(field(locks, 'VatPeriodLockDate')),
      purchasesLockedUntil: nvDate(field(locks, 'PurchaseLockDate')),
    },
  };
}

export async function listAccountingPeriods(client: UpstreamClient) {
  const { periods, locks } = await accountingPeriods(client);
  return { periods, ...locks };
}

/** The fiscal period a date falls in, and the one before it. */
export function periodAround(periods: readonly AccountingPeriod[], date: string) {
  const index = periods.findIndex(p => p.begin !== null && p.end !== null && p.begin <= date && date <= p.end);
  return { current: index >= 0 ? periods[index] : undefined, previous: index > 0 ? periods[index - 1] : undefined };
}

export async function listVoucherTypes(client: UpstreamClient) {
  const list = field(await client.get('vouchertypelist.nv'), 'VoucherTypeList');
  const types = asArray(field(field(list, 'VoucherTypes'), 'VoucherType')).map(t => ({
    netvisorKey: textField(t, 'NetvisorKey'),
    abbreviation: textField(t, 'Abbreviation'),
    name: textField(t, 'Name'),
  }));
  return { voucherTypes: types, defaults: field(list, 'DefaultVoucherTypes') ?? null };
}

export async function listPaymentTerms(client: UpstreamClient) {
  const terms = asArray(field(field(await client.get('paymenttermlist.nv'), 'PaymentTermList'), 'PaymentTerm')).map(t => ({
    netvisorKey: textField(t, 'NetvisorKey'),
    description: textField(t, 'Description'),
    netDays: textField(t, 'NetDays'),
    discountDays: textField(t, 'DiscountDays'),
    discountPercent: nvDecimal(textField(t, 'DiscountPercent')),
    isDefault: textField(t, 'IsDefault') === '1' || textField(t, 'IsDefault')?.toLowerCase() === 'true',
  }));
  return { paymentTerms: terms };
}

export { addDays, withoutStatus };

/**
 * The company's own bank accounts (getbankaccounts.nv), for the payment method of a received payment
 * (netvisor_register_sales_payment with a bank account) and to see which ledger account each one uses.
 */
export async function listCompanyBankAccounts(client: UpstreamClient) {
  return withoutStatus(await client.get('getbankaccounts.nv'));
}
