import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import { isoDate, netvisorKey, RefusedBeforeSending, shortText, withoutStatus, limitRows, LIST_LIMIT } from './common.js';
import { nvBoolean, nvDate, nvDecimal } from './values.js';
import { asArray, el, field, group, textField, xmlDocument } from './xml.js';

/** Purchase invoices, their review and approval, and purchase payments. */

export const listPurchaseInvoicesShape = {
  fromDate: isoDate.optional().describe('Invoice date from, inclusive.'),
  toDate: isoDate.optional().describe('Invoice date to, inclusive.'),
  approvalStatus: z
    .enum(['open', 'approved', 'accepted'])
    .optional()
    .describe('open: waiting for review; approved: checked by the content supervisor; accepted: approved for payment.'),
  paymentStatus: z.enum(['paid', 'unpaid']).optional(),
  invoiceNumber: shortText(50).optional().describe('The vendor\'s invoice number, exact.'),
};

export interface PurchaseInvoiceRow {
  netvisorKey: string | null;
  number: string | null;
  date: string | null;
  vendor: string | null;
  vendorBusinessId: string | null;
  total: string | null;
  paid: string | null;
  open: string | null;
}

export type ListPurchaseInvoicesInput = {
  fromDate?: string;
  toDate?: string;
  approvalStatus?: 'open' | 'approved' | 'accepted';
  paymentStatus?: 'paid' | 'unpaid';
  invoiceNumber?: string;
};

export async function listPurchaseInvoiceRows(client: UpstreamClient, input: ListPurchaseInvoicesInput): Promise<PurchaseInvoiceRow[]> {
  const answer = await client.get('purchaseinvoicelist.nv', {
    begininvoicedate: input.fromDate,
    endinvoicedate: input.toDate,
    invoicestatus: input.approvalStatus,
    paymentstatus: input.paymentStatus,
    invoicenumber: input.invoiceNumber,
  });
  return asArray(field(field(answer, 'PurchaseInvoiceList'), 'PurchaseInvoice')).map(row => ({
    netvisorKey: textField(row, 'NetvisorKey'),
    number: textField(row, 'InvoiceNumber'),
    date: nvDate(field(row, 'InvoiceDate')),
    vendor: textField(row, 'Vendor'),
    vendorBusinessId: textField(row, 'VendorOrganizationIdentifier'),
    total: nvDecimal(textField(row, 'Sum')),
    paid: nvDecimal(textField(row, 'Payments')),
    open: nvDecimal(textField(row, 'OpenSum')),
  }));
}

export async function listPurchaseInvoices(client: UpstreamClient, input: ListPurchaseInvoicesInput) {
  const rows = await listPurchaseInvoiceRows(client, input);
  const { rows: kept, ...limit } = limitRows(rows, 'Narrow the dates or status.', LIST_LIMIT, 500);
  return { currency: 'EUR', invoices: kept, count: kept.length, ...limit };
}

export const getPurchaseInvoiceShape = {
  netvisorKey: netvisorKey.describe('Netvisor key of the purchase invoice.'),
  includeHistory: z.boolean().optional().describe('Also the handling history (who reviewed and approved, and when).'),
};

export async function getPurchaseInvoice(client: UpstreamClient, input: { netvisorKey: number; includeHistory?: boolean }) {
  const answer = await client.get('getpurchaseinvoice.nv', {
    netvisorkey: input.netvisorKey,
    omitattachments: 'true',
    include: input.includeHistory ? 'handlinghistory,paymentinformation' : 'paymentinformation',
    version: 2,
  });
  if (!textField(field(answer, 'PurchaseInvoice'), 'PurchaseInvoiceNetvisorKey')) {
    throw new RefusedBeforeSending('not_found', `no purchase invoice with Netvisor key ${input.netvisorKey}.`);
  }
  return withoutStatus(answer);
}

/** The details the overview and the status changes need, for up to 500 invoices in one request. */
export interface PurchaseInvoiceDetail {
  netvisorKey: string;
  number: string | null;
  vendor: string | null;
  vendorNetvisorKey: string | null;
  date: string | null;
  dueDate: string | null;
  total: string | null;
  paid: string | null;
  approvalStatus: string | null;
  invoiceStatus: string | null;
  isAccounted: boolean | null;
}

export function purchaseInvoiceDetail(invoice: unknown): PurchaseInvoiceDetail {
  return {
    netvisorKey: textField(invoice, 'PurchaseInvoiceNetvisorKey') ?? '',
    number: textField(invoice, 'PurchaseInvoiceNumber'),
    vendor: textField(invoice, 'VendorName'),
    vendorNetvisorKey: textField(invoice, 'VendorNetvisorKey'),
    date: nvDate(field(invoice, 'PurchaseInvoiceDate')),
    dueDate: nvDate(field(invoice, 'PurchaseInvoiceDueDate')),
    total: nvDecimal(textField(invoice, 'PurchaseInvoiceAmount')),
    paid: nvDecimal(textField(invoice, 'PurchaseInvoicePaidAmount')),
    approvalStatus: textField(invoice, 'ApprovalStatus')?.toLowerCase() ?? null,
    invoiceStatus: textField(invoice, 'InvoiceStatus')?.toLowerCase() ?? null,
    isAccounted: nvBoolean(textField(invoice, 'IsAccounted')),
  };
}

/**
 * Splits keys into lists for a query string: at most 500 keys (Netvisor's limit) and at most KEY_LIST_CHARS
 * characters, so the address stays well under the length servers and proxies accept.
 */
export const KEY_LIST_CHARS = 1500;
export function keyChunks(keys: readonly string[], maxKeys = 500, maxChars = KEY_LIST_CHARS): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let length = 0;
  for (const key of keys) {
    const added = key.length + (current.length ? 1 : 0);
    if (current.length && (current.length >= maxKeys || length + added > maxChars)) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    length += key.length + (current.length ? 1 : 0);
    current.push(key);
  }
  if (current.length) chunks.push(current);
  return chunks;
}

export async function purchaseInvoiceDetails(client: UpstreamClient, keys: readonly string[]): Promise<PurchaseInvoiceDetail[]> {
  const out: PurchaseInvoiceDetail[] = [];
  for (const chunk of keyChunks(keys)) {
    const answer = await client.get(
      'getpurchaseinvoice.nv',
      chunk.length === 1 ? { netvisorkey: chunk[0], omitattachments: 'true' } : { netvisorkeylist: chunk.join(','), omitattachments: 'true' },
    );
    const invoices = [...asArray(field(field(answer, 'PurchaseInvoices'), 'PurchaseInvoice')), ...asArray(field(answer, 'PurchaseInvoice'))];
    out.push(...invoices.map(purchaseInvoiceDetail).filter(d => d.netvisorKey !== ''));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// Review and approval (purchaseinvoicepostingdata.nv). Netvisor moves a purchase invoice forward only:
// open -> approved (factual check) -> accepted (approved for payment). Rejections are their own statuses.

export const REVIEW_STATUSES = ['approved', 'contentsupervisorchecked', 'reject', 'contentsupervisorrejected', 'acceptorrejected'] as const;

export const reviewPurchaseInvoiceShape = {
  netvisorKey: netvisorKey.describe('The purchase invoice.'),
  decision: z
    .enum(REVIEW_STATUSES)
    .describe(
      'approved: factually checked (content supervisor); contentsupervisorchecked: checked by the main content supervisor; reject: rejected; contentsupervisorrejected: rejected in the factual check; acceptorrejected: rejected by the approver. None of these approves the invoice for payment.',
    ),
  comment: shortText(500).optional().describe('Comment stored with the decision.'),
};

export const approvePurchaseInvoiceShape = {
  netvisorKey: netvisorKey.describe('The purchase invoice to approve for payment.'),
  comment: shortText(500).optional().describe('Comment stored with the approval.'),
};

async function setPurchaseInvoiceStatus(
  client: UpstreamClient,
  input: { netvisorKey: number; status: string; comment?: string },
) {
  // The status change is sent with the invoice's current "ready for accounting" flag, read right before, so a
  // decision never reopens or locks the accounting of the invoice by itself.
  const [current] = await purchaseInvoiceDetails(client, [String(input.netvisorKey)]);
  if (!current) {
    throw new RefusedBeforeSending('not_found', `no purchase invoice with Netvisor key ${input.netvisorKey}.`);
  }
  const before = current.approvalStatus;
  if (before === 'accepted' && input.status !== 'accepted') {
    throw new RefusedBeforeSending('already_approved', 'the invoice is already approved for payment; Netvisor does not move a purchase invoice back.');
  }
  if (before === 'accepted' && input.status === 'accepted') {
    return { changed: false, netvisorKey: String(input.netvisorKey), status: 'accepted', note: 'It was already approved for payment.' };
  }
  await client.post(
    'purchaseinvoicepostingdata.nv',
    xmlDocument(
      group('purchaseinvoicepostingdata', [
        el('purchaseinvoicenetvisorkey', input.netvisorKey),
        el('status', input.status),
        el('isreadyforaccounting', current.isAccounted ? 1 : 0),
        el('comment', input.comment),
      ]),
    ),
  );
  return { changed: true, netvisorKey: String(input.netvisorKey), statusBefore: before, status: input.status };
}

export async function reviewPurchaseInvoice(client: UpstreamClient, input: { netvisorKey: number; decision: string; comment?: string }) {
  return setPurchaseInvoiceStatus(client, { netvisorKey: input.netvisorKey, status: input.decision, comment: input.comment });
}

/** Final acceptance: the invoice becomes approved for payment. This sets a payment going and is marked so. */
export async function approvePurchaseInvoice(client: UpstreamClient, input: { netvisorKey: number; comment?: string }) {
  return setPurchaseInvoiceStatus(client, { netvisorKey: input.netvisorKey, status: 'accepted', comment: input.comment });
}

export const commentPurchaseInvoiceShape = {
  netvisorKey: netvisorKey.describe('The purchase invoice.'),
  comment: shortText(500).describe('The comment.'),
};

export async function commentPurchaseInvoice(client: UpstreamClient, input: { netvisorKey: number; comment: string }) {
  await client.post(
    'purchaseinvoicecomment.nv',
    xmlDocument(
      group('purchaseinvoicecomments', [
        group('purchaseinvoicecomment', [el('invoicenetvisorkey', input.netvisorKey), el('comment', input.comment)]),
      ]),
    ),
  );
  return { commented: true, netvisorKey: String(input.netvisorKey) };
}

// ---------------------------------------------------------------------------------------------------------------
// Purchase payments

export const listPurchasePaymentsShape = {
  fromDate: isoDate.optional(),
  toDate: isoDate.optional(),
  invoiceNetvisorKey: netvisorKey.optional().describe('Only payments of this purchase invoice.'),
  reference: shortText(50).optional().describe('Reference number, exact.'),
};

export async function listPurchasePayments(
  client: UpstreamClient,
  input: { fromDate?: string; toDate?: string; invoiceNetvisorKey?: number; reference?: string },
) {
  const answer = await client.get('paymentlist.nv', {
    limitBeginDate: input.fromDate,
    limitEndDate: input.toDate,
    limitInvoiceID: input.invoiceNetvisorKey,
    limitReference: input.reference,
  });
  return withoutStatus(answer);
}
