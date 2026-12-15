import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { isoDate, RefusedBeforeSending } from './common.js';
import { accountingPeriods, periodAround, voucherRows } from './ledger.js';
import { purchaseInvoiceDetails, listPurchaseInvoiceRows } from './purchases.js';
import { listSalesInvoiceRows, type SalesInvoiceRow } from './sales.js';
import { addDays, addMonths, daysBetween, fromCents, monthsBetween, toCents, todayInFinland } from './values.js';

/**
 * Overviews that answer everyday questions in one call, in a fixed form (outputSchema): amounts as decimal strings
 * with two decimals next to the currency, dates ISO 8601, null for a value Netvisor did not give.
 */

const DECIMAL = /^-?\d+\.\d{2}$/;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const money = z.string().regex(DECIMAL);
const date = z.string().regex(ISO);

// ---------------------------------------------------------------------------------------------------------------
// Receivables

export const receivablesOverviewShape = {
  asOf: isoDate.optional().describe('The day to age the invoices against; default today (Finnish time).'),
  customerNetvisorKey: z.number().int().positive().optional().describe('Only this customer.'),
  maxInvoices: z.number().int().min(0).max(200).optional().describe('How many of the most overdue invoices to list (default 25).'),
};

const bucket = z.strictObject({ count: z.number().int(), amount: money });

export const receivablesOutputShape = {
  asOf: date,
  currency: z.literal('EUR'),
  totalOpen: money.describe('Open amount of all unpaid invoices.'),
  totalOverdue: money.describe('Open amount past the due date.'),
  ageing: z
    .strictObject({ notDue: bucket, days1to30: bucket, days31to60: bucket, days61to90: bucket, over90: bucket })
    .describe('Open amounts by days past due.'),
  customers: z
    .array(
      z.strictObject({
        customerNetvisorKey: z.string().nullable(),
        customerName: z.string().nullable(),
        open: money,
        overdue: money,
        invoices: z.number().int(),
        overdueInvoices: z.number().int(),
        oldestDueDate: date.nullable(),
      }),
    )
    .describe('Customers with an open amount, most overdue first.'),
  overdueInvoices: z
    .array(
      z.strictObject({
        netvisorKey: z.string().nullable(),
        number: z.string().nullable(),
        customerName: z.string().nullable(),
        dueDate: date.nullable(),
        daysOverdue: z.number().int(),
        open: money,
      }),
    )
    .describe('The most overdue invoices, oldest first.'),
};

/** All rows of a list, following Netvisor's key paging when a page looks full. */
async function allSalesRows(client: UpstreamClient, status: string, customer?: number): Promise<SalesInvoiceRow[]> {
  const rows: SalesInvoiceRow[] = [];
  let above: number | undefined;
  for (let page = 0; page < 20; page += 1) {
    const batch = await listSalesInvoiceRows(client, { status, customerNetvisorKey: customer, aboveNetvisorKey: above });
    rows.push(...batch);
    const max = Math.max(...batch.map(r => Number(r.netvisorKey ?? 0)));
    if (batch.length < 500 || !Number.isFinite(max) || max <= (above ?? 0)) break;
    above = max;
  }
  return rows;
}

export async function receivablesOverview(
  client: UpstreamClient,
  input: { asOf?: string; customerNetvisorKey?: number; maxInvoices?: number },
) {
  const asOf = input.asOf ?? todayInFinland();
  const byKey = new Map<string, SalesInvoiceRow>();
  for (const status of ['open', 'overdue']) {
    for (const row of await allSalesRows(client, status, input.customerNetvisorKey)) {
      byKey.set(row.netvisorKey ?? `${byKey.size}`, row);
    }
  }
  const ageing = { notDue: [0, 0n], days1to30: [0, 0n], days31to60: [0, 0n], days61to90: [0, 0n], over90: [0, 0n] } as Record<
    string,
    [number, bigint]
  >;
  const customers = new Map<string, { key: string | null; name: string | null; open: bigint; overdue: bigint; n: number; od: number; oldest: string | null }>();
  const overdue: Array<{ netvisorKey: string | null; number: string | null; customerName: string | null; dueDate: string | null; daysOverdue: number; open: bigint }> = [];
  let totalOpen = 0n;
  let totalOverdue = 0n;
  for (const row of byKey.values()) {
    const open = toCents(row.open) ?? 0n;
    if (open === 0n) continue;
    const days = row.dueDate ? daysBetween(row.dueDate, asOf) : 0;
    const key = days <= 0 ? 'notDue' : days <= 30 ? 'days1to30' : days <= 60 ? 'days31to60' : days <= 90 ? 'days61to90' : 'over90';
    ageing[key]![0] += 1;
    ageing[key]![1] += open;
    totalOpen += open;
    const id = row.customerNetvisorKey ?? row.customerName ?? '?';
    const c = customers.get(id) ?? { key: row.customerNetvisorKey, name: row.customerName, open: 0n, overdue: 0n, n: 0, od: 0, oldest: null };
    c.open += open;
    c.n += 1;
    if (days > 0) {
      c.overdue += open;
      c.od += 1;
      totalOverdue += open;
      if (row.dueDate && (c.oldest === null || row.dueDate < c.oldest)) c.oldest = row.dueDate;
      overdue.push({ netvisorKey: row.netvisorKey, number: row.number, customerName: row.customerName, dueDate: row.dueDate, daysOverdue: days, open });
    }
    customers.set(id, c);
  }
  const b = (k: string) => ({ count: ageing[k]![0], amount: fromCents(ageing[k]![1]) });
  return {
    asOf,
    currency: 'EUR' as const,
    totalOpen: fromCents(totalOpen),
    totalOverdue: fromCents(totalOverdue),
    ageing: { notDue: b('notDue'), days1to30: b('days1to30'), days31to60: b('days31to60'), days61to90: b('days61to90'), over90: b('over90') },
    customers: [...customers.values()]
      .sort((x, y) => (y.overdue > x.overdue ? 1 : y.overdue < x.overdue ? -1 : y.open > x.open ? 1 : y.open < x.open ? -1 : 0))
      .map(c => ({
        customerNetvisorKey: c.key,
        customerName: c.name,
        open: fromCents(c.open),
        overdue: fromCents(c.overdue),
        invoices: c.n,
        overdueInvoices: c.od,
        oldestDueDate: c.oldest,
      })),
    overdueInvoices: overdue
      .sort((x, y) => y.daysOverdue - x.daysOverdue)
      .slice(0, input.maxInvoices ?? 25)
      .map(i => ({ ...i, open: fromCents(i.open) })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Payables

export const payablesOverviewShape = {
  asOf: isoDate.optional().describe('The day to compare due dates with; default today (Finnish time).'),
  dueWithinDays: z.number().int().min(0).max(90).optional().describe('What counts as due soon, in days (default 7).'),
  maxInvoices: z.number().int().min(0).max(200).optional().describe('How many invoices to list (default 50), earliest due first.'),
};

const payableBucket = z.strictObject({ count: z.number().int(), amount: money });

export const payablesOutputShape = {
  asOf: date,
  currency: z.literal('EUR'),
  totalUnpaid: money,
  waitingForReview: payableBucket.describe('Not yet checked (status open).'),
  reviewedNotApproved: payableBucket.describe('Checked by the content supervisor, not yet approved for payment.'),
  approvedForPayment: payableBucket.describe('Approved for payment, not yet paid.'),
  overdue: payableBucket.describe('Unpaid and past the due date.'),
  dueSoon: payableBucket.describe('Unpaid and due within dueWithinDays.'),
  invoices: z.array(
    z.strictObject({
      netvisorKey: z.string(),
      number: z.string().nullable(),
      vendor: z.string().nullable(),
      dueDate: date.nullable(),
      daysToDue: z.number().int().nullable().describe('Negative when overdue.'),
      open: money,
      approvalStatus: z.string().nullable(),
    }),
  ),
};

export async function payablesOverview(client: UpstreamClient, input: { asOf?: string; dueWithinDays?: number; maxInvoices?: number }) {
  const asOf = input.asOf ?? todayInFinland();
  const soon = addDays(asOf, input.dueWithinDays ?? 7);
  const rows = await listPurchaseInvoiceRows(client, { paymentStatus: 'unpaid' });
  const openByKey = new Map(rows.map(r => [r.netvisorKey ?? '', toCents(r.open) ?? 0n]));
  const details = await purchaseInvoiceDetails(
    client,
    rows.map(r => r.netvisorKey).filter((k): k is string => Boolean(k)),
  );
  const sum = () => ({ count: 0, amount: 0n });
  const totals = { unpaid: 0n, waiting: sum(), reviewed: sum(), approved: sum(), overdue: sum(), soon: sum() };
  const add = (b: { count: number; amount: bigint }, v: bigint) => {
    b.count += 1;
    b.amount += v;
  };
  const listed = [];
  for (const d of details) {
    const open = openByKey.get(d.netvisorKey) ?? (toCents(d.total) ?? 0n) - (toCents(d.paid) ?? 0n);
    if (open === 0n) continue;
    totals.unpaid += open;
    if (d.approvalStatus === 'accepted') add(totals.approved, open);
    else if (d.approvalStatus === 'approved' || d.approvalStatus === 'contentsupervisorchecked') add(totals.reviewed, open);
    else add(totals.waiting, open);
    if (d.dueDate && d.dueDate < asOf) add(totals.overdue, open);
    else if (d.dueDate && d.dueDate <= soon) add(totals.soon, open);
    listed.push({
      netvisorKey: d.netvisorKey,
      number: d.number,
      vendor: d.vendor,
      dueDate: d.dueDate,
      daysToDue: d.dueDate ? daysBetween(asOf, d.dueDate) : null,
      open,
      approvalStatus: d.approvalStatus,
    });
  }
  const out = (b: { count: number; amount: bigint }) => ({ count: b.count, amount: fromCents(b.amount) });
  return {
    asOf,
    currency: 'EUR' as const,
    totalUnpaid: fromCents(totals.unpaid),
    waitingForReview: out(totals.waiting),
    reviewedNotApproved: out(totals.reviewed),
    approvedForPayment: out(totals.approved),
    overdue: out(totals.overdue),
    dueSoon: out(totals.soon),
    invoices: listed
      .sort((x, y) => (x.dueDate ?? '9999').localeCompare(y.dueDate ?? '9999'))
      .slice(0, input.maxInvoices ?? 50)
      .map(i => ({ ...i, open: fromCents(i.open) })),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Profit and loss

export const profitAndLossShape = {
  fromDate: isoDate.optional().describe('Period start; default the start of the current fiscal period.'),
  toDate: isoDate.optional().describe('Period end; default today (Finnish time).'),
  compare: z
    .boolean()
    .optional()
    .describe('Compare with the same months of the previous fiscal period (default true). Fiscal periods can be up to 18 months.'),
};

const pnlTotals = z.strictObject({
  revenue: money.describe('Accounts 3000-3999, credit shown positive.'),
  materialsAndServices: money.describe('Accounts 4000-4999.'),
  personnel: money.describe('Accounts 5000-6999.'),
  otherOperatingExpenses: money.describe('Accounts 7000-8999.'),
  financialItemsAndTaxes: money.describe('Accounts 9000-9999, a cost shown positive.'),
  result: money.describe('Profit (positive) or loss (negative): revenue less all costs.'),
});

export const profitAndLossOutputShape = {
  currency: z.literal('EUR'),
  period: z.strictObject({ from: date, to: date }),
  comparison: z.strictObject({ from: date, to: date }).nullable().describe('The same months of the previous fiscal period, or null.'),
  fiscalPeriod: z.strictObject({ from: date.nullable(), to: date.nullable() }).nullable(),
  grouping: z.string().describe('How accounts are grouped.'),
  totals: pnlTotals,
  comparisonTotals: pnlTotals.nullable(),
  accounts: z
    .array(
      z.strictObject({
        account: z.string(),
        amount: money.describe('Debit positive, credit negative, as in the ledger.'),
        comparisonAmount: money.nullable(),
      }),
    )
    .describe('Every income statement account with entries, by number.'),
};

async function pnlByAccount(client: UpstreamClient, from: string, to: string): Promise<Map<string, bigint>> {
  const vouchers = await voucherRows(client, { fromDate: from, toDate: to, accountFrom: '3000', accountTo: '9999' });
  const sums = new Map<string, bigint>();
  for (const v of vouchers) {
    for (const line of v.lines) {
      if (!line.account || Number(line.account) < 3000 || Number(line.account) > 9999) continue;
      sums.set(line.account, (sums.get(line.account) ?? 0n) + (toCents(line.amount) ?? 0n));
    }
  }
  return sums;
}

function totalsOf(sums: Map<string, bigint>) {
  let revenue = 0n;
  let materials = 0n;
  let personnel = 0n;
  let other = 0n;
  let financial = 0n;
  for (const [account, value] of sums) {
    const n = Number(account.padEnd(4, '0').slice(0, 4));
    if (n < 4000) revenue -= value;
    else if (n < 5000) materials += value;
    else if (n < 7000) personnel += value;
    else if (n < 9000) other += value;
    else financial += value;
  }
  return {
    revenue: fromCents(revenue),
    materialsAndServices: fromCents(materials),
    personnel: fromCents(personnel),
    otherOperatingExpenses: fromCents(other),
    financialItemsAndTaxes: fromCents(financial),
    result: fromCents(revenue - materials - personnel - other - financial),
  };
}

function isMonthEnd(d: string): boolean {
  return addDays(d, 1).slice(8) === '01';
}

export async function profitAndLoss(client: UpstreamClient, input: { fromDate?: string; toDate?: string; compare?: boolean }) {
  const today = todayInFinland();
  const { periods } = await accountingPeriods(client);
  const to = input.toDate ?? today;
  const { current, previous } = periodAround(periods, input.fromDate ?? to);
  const from = input.fromDate ?? current?.begin ?? `${to.slice(0, 4)}-01-01`;
  if (to < from) throw new RefusedBeforeSending('invalid_range', 'toDate is before fromDate.');
  if (daysBetween(from, to) > 560) throw new RefusedBeforeSending('invalid_range', 'the period may be at most 18 months.');

  let comparison: { from: string; to: string } | null = null;
  if (input.compare !== false && current?.begin && previous?.begin) {
    // The same months of the previous fiscal period: shifted back by that period's length in months, whatever it is.
    const shift = monthsBetween(previous.begin, current.begin);
    const cFrom = addMonths(from, -shift);
    let cTo = addMonths(to, -shift);
    if (isMonthEnd(to)) cTo = addDays(addMonths(addDays(to, 1), -shift), -1);
    comparison = { from: cFrom, to: cTo };
  }
  const sums = await pnlByAccount(client, from, to);
  const cSums = comparison ? await pnlByAccount(client, comparison.from, comparison.to) : null;
  const accounts = [...new Set([...sums.keys(), ...(cSums?.keys() ?? [])])].sort((a, b) => Number(a) - Number(b));
  return {
    currency: 'EUR' as const,
    period: { from, to },
    comparison,
    fiscalPeriod: current ? { from: current.begin, to: current.end } : null,
    grouping:
      'By the usual Finnish account numbering: 3000-3999 revenue, 4000-4999 materials and services, 5000-6999 personnel, 7000-8999 other operating expenses, 9000-9999 financial items and taxes. Read the accounts list if the chart is numbered otherwise.',
    totals: totalsOf(sums),
    comparisonTotals: cSums ? totalsOf(cSums) : null,
    accounts: accounts.map(account => ({
      account,
      amount: fromCents(sums.get(account) ?? 0n),
      comparisonAmount: cSums ? fromCents(cSums.get(account) ?? 0n) : null,
    })),
  };
}
