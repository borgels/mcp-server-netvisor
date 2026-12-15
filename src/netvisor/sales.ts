import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  allowDuplicate,
  countryCode,
  dimensionInput,
  dimensionNodes,
  insertedKey,
  insertedKeys,
  isoDate,
  netvisorKey,
  positiveAmount,
  RefusedBeforeSending,
  shortText,
  vatCode,
  vatPercent,
  limitRows,
  LIST_LIMIT,
  withoutStatus,
} from './common.js';
import { fromCents, nvDate, nvDecimal, toCents, toNvAmount, todayInFinland } from './values.js';
import { asArray, el, field, group, textField, textValue, xmlDocument, type XmlNode } from './xml.js';

/** Sales invoices, sales orders, credit notes and sales payments. */

export const SALES_INVOICE_STATUSES = ['open', 'overdue', 'paid', 'unsent', 'creditloss', 'rejected', 'incollection'] as const;
export const SALES_ORDER_STATUSES = ['undelivered', 'delivered', 'billed', 'archived'] as const;

export const listSalesInvoicesShape = {
  kind: z
    .enum(['invoices', 'invoices_and_drafts', 'orders'])
    .optional()
    .describe('invoices (default): sent and open invoices; invoices_and_drafts: also unsent drafts; orders: sales orders.'),
  fromDate: isoDate.optional().describe('Invoice (or order) date from, inclusive.'),
  toDate: isoDate.optional().describe('Invoice (or order) date to, inclusive.'),
  status: z
    .enum([...SALES_INVOICE_STATUSES, ...SALES_ORDER_STATUSES])
    .optional()
    .describe('Invoices: open, overdue, paid, unsent, creditloss, rejected, incollection. Orders: undelivered, delivered, billed, archived.'),
  customerNetvisorKey: netvisorKey.optional().describe('Only this customer.'),
  customerCode: shortText(50).optional().describe('Only the customer with this code.'),
  invoiceNumber: shortText(50).optional().describe('Exact invoice number.'),
  aboveNetvisorKey: netvisorKey.optional().describe('Only invoices with a larger Netvisor key: for paging through many.'),
};

export interface SalesInvoiceRow {
  netvisorKey: string | null;
  number: string | null;
  date: string | null;
  dueDate: string | null;
  status: string | null;
  substatus: string | null;
  customerNetvisorKey: string | null;
  customerCode: string | null;
  customerName: string | null;
  referenceNumber: string | null;
  total: string | null;
  open: string | null;
}

export function salesInvoiceRow(row: unknown): SalesInvoiceRow {
  const status = field(row, 'InvoiceStatus');
  return {
    netvisorKey: textField(row, 'NetvisorKey'),
    number: textField(row, 'InvoiceNumber'),
    date: nvDate(field(row, 'Invoicedate')),
    dueDate: nvDate(field(row, 'InvoiceDueDate')),
    status: textValue(status),
    substatus: textField(status, 'substatus'),
    customerNetvisorKey: textField(row, 'CustomerNetvisorKey'),
    customerCode: textField(row, 'CustomerCode'),
    customerName: textField(row, 'CustomerName'),
    referenceNumber: textField(row, 'ReferenceNumber'),
    total: nvDecimal(textField(row, 'InvoiceSum')),
    open: nvDecimal(textField(row, 'OpenSum')),
  };
}

export type ListSalesInvoicesInput = {
  kind?: 'invoices' | 'invoices_and_drafts' | 'orders';
  fromDate?: string;
  toDate?: string;
  status?: string;
  customerNetvisorKey?: number;
  customerCode?: string;
  invoiceNumber?: string;
  aboveNetvisorKey?: number;
};

export async function listSalesInvoiceRows(client: UpstreamClient, input: ListSalesInvoicesInput): Promise<SalesInvoiceRow[]> {
  const answer = await client.get('salesinvoicelist.nv', {
    listtype: input.kind === 'orders' ? 'preinvoice' : input.kind === 'invoices_and_drafts' ? 'draftandinvoice' : undefined,
    begininvoicedate: input.fromDate,
    endinvoicedate: input.toDate,
    invoicestatus: input.status,
    customernetvisorkey: input.customerNetvisorKey,
    customercode: input.customerCode,
    invoicenumber: input.invoiceNumber,
    invoicesabovenetvisorkey: input.aboveNetvisorKey,
  });
  return asArray(field(field(answer, 'SalesInvoiceList'), 'SalesInvoice')).map(salesInvoiceRow);
}

export async function listSalesInvoices(client: UpstreamClient, input: ListSalesInvoicesInput) {
  const rows = await listSalesInvoiceRows(client, input);
  const { rows: kept, ...limit } = limitRows(rows, 'Narrow the dates or status, or page on with aboveNetvisorKey set to the largest key returned.', LIST_LIMIT, 500);
  return { kind: input.kind ?? 'invoices', currency: 'EUR', invoices: kept, count: kept.length, ...limit };
}

export const getSalesInvoiceShape = {
  netvisorKey: netvisorKey.describe('Netvisor key of the sales invoice or sales order.'),
  includeHistory: z.boolean().optional().describe('Also the sending and printing history and the events.'),
};

export async function getSalesInvoice(client: UpstreamClient, input: { netvisorKey: number; includeHistory?: boolean }) {
  const answer = await client.get('getsalesinvoice.nv', {
    netvisorkey: input.netvisorKey,
    showcommentlines: '1',
    pdfimage: 'nopdf',
    replyoption: input.includeHistory ? 17 : 16,
    showprocesshistory: input.includeHistory ? '1' : undefined,
  });
  const invoice = field(answer, 'SalesInvoice');
  if (!textField(invoice, 'SalesInvoiceNetvisorKey')) {
    // Netvisor answers OK with an empty element for a key it does not know.
    throw new RefusedBeforeSending('not_found', `no sales invoice or order with Netvisor key ${input.netvisorKey}.`);
  }
  return withoutStatus(answer);
}

export async function getSalesOrder(client: UpstreamClient, input: { netvisorKey: number }) {
  const answer = await client.get('getorder.nv', { netvisorkey: input.netvisorKey, showcommentlines: '1' });
  return withoutStatus(answer);
}

// ---------------------------------------------------------------------------------------------------------------
// Creating sales invoices, orders and credit notes

export const salesLine = z.strictObject({
  productCode: shortText(50).describe('Product code of an existing product (netvisor_list_products).'),
  name: shortText(200).optional().describe('Line text; default the product name.'),
  quantity: z.string().trim().regex(/^\d{1,9}(\.\d{1,4})?$/).describe('Quantity, a positive decimal string ("2", "1.5").'),
  unitPrice: positiveAmount.describe('Unit price without VAT (net).'),
  vatPercent,
  vatCode: vatCode.optional().describe('VAT code; default KOMY (domestic sales).'),
  discountPercent: z.string().trim().regex(/^\d{1,2}(\.\d{1,2})?$/).optional(),
  accountNumber: z.string().regex(/^\d{1,10}$/).optional().describe('Sales account suggestion.'),
  freeText: shortText(500).optional(),
  dimensions: z.array(dimensionInput).max(10).optional(),
});
export type SalesLineInput = z.infer<typeof salesLine>;

export const createSalesInvoiceShape = {
  customerNetvisorKey: netvisorKey.describe('The customer (netvisor_list_customers). Name and address come from the customer card.'),
  date: isoDate.describe('Invoice date.'),
  dueDate: isoDate.optional().describe('Due date; default from the payment term.'),
  deliveryDate: isoDate.optional(),
  paymentTermNetDays: z.number().int().min(0).max(365).optional().describe('Days to pay; default the customer\'s or company\'s term.'),
  ourReference: shortText(100).optional(),
  yourReference: shortText(100).optional(),
  freeTextBeforeLines: shortText(1000).optional(),
  freeTextAfterLines: shortText(1000).optional(),
  privateComment: shortText(1000).optional().describe('Internal comment, not printed.'),
  orderNumber: shortText(50).optional(),
  lines: z.array(salesLine).min(1).max(200),
  allowDuplicate,
};

export const createSalesOrderShape = (() => {
  const { dueDate: _due, paymentTermNetDays: _term, ...rest } = createSalesInvoiceShape;
  return rest;
})();

export const createCreditNoteShape = {
  creditedInvoiceNetvisorKey: netvisorKey.describe('The sales invoice to credit.'),
  date: isoDate.describe('Date of the credit note.'),
  lines: z
    .array(salesLine)
    .min(1)
    .max(200)
    .optional()
    .describe('Lines to credit, with positive quantities. Left out: the whole invoice is credited, line by line.'),
  reason: shortText(500).optional().describe('Why it is credited; printed before the lines.'),
  matchToInvoice: z.boolean().optional().describe('Also set the credit note against the invoice (default true).'),
  allowDuplicate,
};

export type CreateSalesInvoiceInput = {
  customerNetvisorKey: number;
  date: string;
  dueDate?: string;
  deliveryDate?: string;
  paymentTermNetDays?: number;
  ourReference?: string;
  yourReference?: string;
  freeTextBeforeLines?: string;
  freeTextAfterLines?: string;
  privateComment?: string;
  orderNumber?: string;
  lines: SalesLineInput[];
  allowDuplicate?: boolean;
};

/** Gross total of the lines, in hundredths: quantity x net price, less discount, plus VAT, rounded per line. */
export function linesGrossCents(lines: readonly SalesLineInput[], sign = 1n): bigint {
  let total = 0n;
  for (const line of lines) {
    // Quantity has up to four decimals and price two: work in 1/1_000_000 and round once per line.
    const qty = BigInt(Math.round(Number(line.quantity) * 10_000));
    const price = toCents(line.unitPrice) ?? 0n;
    const discount = BigInt(Math.round(Number(line.discountPercent ?? '0') * 100));
    const vat = BigInt(Math.round(Number(line.vatPercent) * 100));
    const net = (qty * price * (10_000n - discount)) / 10_000n; // in 1/10_000 cents
    const gross = (net * (10_000n + vat)) / 10_000n;
    total += (gross + 5_000n) / 10_000n;
  }
  return total * sign;
}

function lineNode(line: SalesLineInput, negate: boolean): XmlNode {
  return {
    name: 'invoiceline',
    children: [
      {
        name: 'salesinvoiceproductline',
        children: [
          el('productidentifier', line.productCode, { type: 'customer' }),
          el('productname', line.name ?? line.productCode),
          el('productunitprice', toNvAmount(line.unitPrice), { type: 'net' }),
          el('productvatpercentage', line.vatPercent, { vatcode: line.vatCode ?? 'KOMY' }),
          el('salesinvoiceproductlinequantity', negate ? `-${line.quantity}` : line.quantity),
          el('salesinvoiceproductlinediscountpercentage', line.discountPercent),
          el('salesinvoiceproductlinefreetext', line.freeText),
          el('accountingaccountsuggestion', line.accountNumber),
          ...dimensionNodes(line.dimensions),
        ].filter((n): n is XmlNode => Boolean(n)),
      },
    ],
  };
}

/** salesinvoice.dtd, in its order. Name and address are not sent: Netvisor takes them from the customer card. */
function salesInvoiceXml(
  input: Omit<CreateSalesInvoiceInput, 'allowDuplicate'>,
  options: { type: 'invoice' | 'order'; status: string; negate?: boolean; paymentTermKey?: string },
): string {
  const total = fromCents(linesGrossCents(input.lines, options.negate ? -1n : 1n));
  return xmlDocument(
    group('salesinvoice', [
      el('salesinvoicedate', input.date, { format: 'ansi' }),
      el('salesinvoiceduedate', input.dueDate, { format: 'ansi' }),
      el('salesinvoicedeliverydate', input.deliveryDate, { format: 'ansi' }),
      el('salesinvoiceamount', toNvAmount(total)),
      el('invoicetype', options.type),
      el('salesinvoicestatus', options.status, { type: 'netvisor' }),
      el('salesinvoicefreetextbeforelines', input.freeTextBeforeLines),
      el('salesinvoicefreetextafterlines', input.freeTextAfterLines),
      el('salesinvoiceourreference', input.ourReference),
      el('salesinvoiceyourreference', input.yourReference),
      el('salesinvoiceprivatecomment', input.privateComment),
      el('invoicingcustomeridentifier', input.customerNetvisorKey, { type: 'netvisor' }),
      el('paymenttermnetdays', input.paymentTermNetDays),
      el('paymentterm', options.paymentTermKey, { type: 'netvisor' }),
      el('ordernumber', input.orderNumber),
      group(
        'invoicelines',
        input.lines.map(line => lineNode(line, options.negate === true)),
      ),
    ]),
  );
}

/**
 * Netvisor needs a due date or a payment term on an invoice. Without either from the caller, the customer's default
 * term is used, or else the company's default term (paymenttermlist.nv). Read right before; never kept.
 */
async function defaultPaymentTerm(client: UpstreamClient, input: CreateSalesInvoiceInput): Promise<string | undefined> {
  if (input.dueDate !== undefined || input.paymentTermNetDays !== undefined) return undefined;
  const customer = field(await client.get('getcustomer.nv', { id: input.customerNetvisorKey }), 'Customer');
  const own = textField(field(field(customer, 'CustomerAdditionalInformation'), 'DefaultPaymentTerm'), 'NetvisorKey');
  if (own && own !== '0') return own;
  const terms = asArray(field(field(await client.get('paymenttermlist.nv'), 'PaymentTermList'), 'PaymentTerm'));
  const fallback = terms.find(t => ['1', 'true'].includes((textField(t, 'IsDefault') ?? '').toLowerCase())) ?? terms[0];
  const key = textField(fallback, 'NetvisorKey');
  if (!key) {
    throw new RefusedBeforeSending('payment_term_missing', 'give a due date or paymentTermNetDays: the customer and the company have no default payment term.');
  }
  return key;
}

/**
 * Netvisor has no idempotency key. Before a new invoice or order, the same customer's documents on the same date are
 * read, and one with the same total refuses the call: a repeated call does not make a second invoice.
 */
async function refuseSameDocument(
  client: UpstreamClient,
  input: CreateSalesInvoiceInput,
  kind: 'invoices_and_drafts' | 'orders',
  totalCents: bigint,
) {
  if (input.allowDuplicate) return;
  const rows = await listSalesInvoiceRows(client, {
    kind,
    fromDate: input.date,
    toDate: input.date,
    customerNetvisorKey: input.customerNetvisorKey,
  });
  const same = rows.find(r => toCents(r.total) === totalCents);
  if (same) {
    throw new RefusedBeforeSending(
      'possible_duplicate',
      `the customer already has ${kind === 'orders' ? 'an order' : 'an invoice'} on that date with the same total (Netvisor key ${same.netvisorKey}). Use it, or repeat with allowDuplicate after the user has asked for another.`,
    );
  }
}

export async function createSalesInvoice(client: UpstreamClient, input: CreateSalesInvoiceInput) {
  const total = linesGrossCents(input.lines);
  await refuseSameDocument(client, input, 'invoices_and_drafts', total);
  const { allowDuplicate: _ignored, ...rest } = input;
  const paymentTermKey = await defaultPaymentTerm(client, input);
  // Created unsent: it is not sent to the customer. Sending happens in Netvisor.
  const answer = await client.post('salesinvoice.nv', salesInvoiceXml(rest, { type: 'invoice', status: 'unsent', paymentTermKey }), {
    method: 'add',
  });
  return { created: true, netvisorKey: insertedKey(answer), status: 'unsent', total: fromCents(total), currency: 'EUR' };
}

export async function createSalesOrder(client: UpstreamClient, input: CreateSalesInvoiceInput) {
  const total = linesGrossCents(input.lines);
  await refuseSameDocument(client, input, 'orders', total);
  const { allowDuplicate: _ignored, ...rest } = input;
  // An order needs a due date or a payment term as an invoice does (tried in Netvisor's test environment).
  const paymentTermKey = await defaultPaymentTerm(client, input);
  const answer = await client.post('salesinvoice.nv', salesInvoiceXml(rest, { type: 'order', status: 'undelivered', paymentTermKey }), {
    method: 'add',
  });
  return { created: true, netvisorKey: insertedKey(answer), status: 'undelivered', total: fromCents(total), currency: 'EUR' };
}

/** The lines of an existing invoice, as input lines (for crediting it whole). */
function linesOf(invoice: unknown): SalesLineInput[] {
  const lines = asArray(field(field(field(invoice, 'InvoiceLines'), 'InvoiceLine'), 'SalesInvoiceProductLine'));
  return lines.map(line => {
    const vat = field(line, 'ProductVatPercentage');
    const vatCodeText = textField(vat, 'vatcode');
    const price = nvDecimal(textField(line, 'ProductUnitPrice'));
    const quantity = (textField(line, 'SalesInvoiceProductLineQuantity') ?? '1').replace(',', '.').replace(/^-/, '');
    const code = textValue(field(line, 'productidentifier'));
    if (!price || !code) {
      throw new RefusedBeforeSending('lines_unreadable', 'the invoice lines could not be read; give the lines to credit.');
    }
    return {
      productCode: code,
      name: textField(line, 'ProductName') ?? undefined,
      quantity,
      unitPrice: price.replace(/^-/, ''),
      vatPercent: (textValue(vat) ?? '0').replace(',', '.'),
      ...(vatCodeText ? { vatCode: vatCodeText as SalesLineInput['vatCode'] } : {}),
      discountPercent: (textField(line, 'SalesInvoiceProductLineDiscountPercentage') ?? '0').replace(',', '.'),
    } as SalesLineInput;
  });
}

/**
 * The status of an invoice or order read with getsalesinvoice.nv or getorder.nv. The element's text is a label in the
 * interface language ("Due for payment"); the `status` attribute holds the status itself (unsent, open, overdue, ...).
 */
export function documentStatus(doc: unknown): string | null {
  const node = field(doc, 'InvoiceStatus');
  const attribute = textField(node, 'status');
  return (attribute ?? textValue(node))?.trim().toLowerCase() || null;
}

/**
 * A credit note is a sales invoice with negative quantities (Netvisor has no separate credit note resource). It is
 * created open, as the credit of a sent invoice is, and by default set against the invoice with matchcreditnote.nv.
 */
export async function createCreditNote(
  client: UpstreamClient,
  input: {
    creditedInvoiceNetvisorKey: number;
    date: string;
    lines?: SalesLineInput[];
    reason?: string;
    matchToInvoice?: boolean;
    allowDuplicate?: boolean;
  },
) {
  const original = field(await getSalesInvoice(client, { netvisorKey: input.creditedInvoiceNetvisorKey }), 'SalesInvoice');
  const customer = Number(textField(original, 'InvoicingCustomerNetvisorKey'));
  if (!Number.isInteger(customer) || customer <= 0) {
    throw new RefusedBeforeSending('not_found', 'the customer of the invoice could not be read.');
  }
  if (documentStatus(original) === 'unsent') {
    throw new RefusedBeforeSending('invoice_unsent', 'the invoice has not been sent; change or delete it instead of crediting it.');
  }
  const lines = input.lines ?? linesOf(original);
  const number = textField(original, 'SalesInvoiceNumber');
  const totalCents = linesGrossCents(lines, -1n);
  if (!input.allowDuplicate) {
    // The same credit for the same customer on the same day: a repeated call, most likely after a timeout.
    const sameDay = await listSalesInvoiceRows(client, {
      kind: 'invoices_and_drafts',
      customerNetvisorKey: customer,
      fromDate: input.date,
      toDate: input.date,
    });
    const found = sameDay.find(row => row.total !== null && toCents(row.total) === totalCents);
    if (found) {
      throw new RefusedBeforeSending(
        'possible_duplicate',
        `the customer already has an invoice or credit note of ${fromCents(totalCents)} EUR dated ${input.date} (Netvisor key ${found.netvisorKey}). Check it; set allowDuplicate to create another.`,
      );
    }
  }
  const answer = await client.post(
    'salesinvoice.nv',
    salesInvoiceXml(
      {
        customerNetvisorKey: customer,
        date: input.date,
        freeTextBeforeLines: input.reason ?? (number ? `Credit note for invoice ${number}` : undefined),
        lines,
        dueDate: input.date,
      },
      { type: 'invoice', status: 'open', negate: true },
    ),
    { method: 'add' },
  );
  const key = insertedKey(answer);
  const result = { created: true, netvisorKey: key, total: fromCents(totalCents), currency: 'EUR' };
  if (!key || input.matchToInvoice === false) {
    return { ...result, matchedToInvoice: false };
  }
  try {
    await client.post(
      'matchcreditnote.nv',
      xmlDocument(
        group('matchcreditnote', [el('creditnotenetvisorkey', key), el('invoicenetvisorkey', input.creditedInvoiceNetvisorKey)]),
      ),
    );
  } catch (error) {
    // The credit note exists. Say so with its key, so it is matched with netvisor_match_credit_note and not created again.
    const why = error instanceof Error ? error.message : 'unknown error';
    return {
      ...result,
      matchedToInvoice: false,
      matchError: why,
      next: `The credit note was created (Netvisor key ${key}) but not matched to the invoice. Match it with netvisor_match_credit_note; do not create it again.`,
    };
  }
  return { ...result, matchedToInvoice: true };
}

export const matchCreditNoteShape = {
  creditNoteNetvisorKey: netvisorKey.describe('The credit note.'),
  invoiceNetvisorKey: netvisorKey.describe('The invoice to set it against.'),
};

export async function matchCreditNote(client: UpstreamClient, input: { creditNoteNetvisorKey: number; invoiceNetvisorKey: number }) {
  const answer = await client.post(
    'matchcreditnote.nv',
    xmlDocument(
      group('matchcreditnote', [
        el('creditnotenetvisorkey', input.creditNoteNetvisorKey),
        el('invoicenetvisorkey', input.invoiceNetvisorKey),
      ]),
    ),
  );
  return { matched: true, paymentNetvisorKeys: insertedKeys(answer) };
}

// ---------------------------------------------------------------------------------------------------------------
// Status, deletion and invoicing of orders

export const setSalesInvoiceStatusShape = {
  netvisorKeys: z.array(netvisorKey).min(1).max(100).describe('The sales invoices.'),
  status: z
    .enum(['open', 'overdue', 'reminded', 'requested', 'collected', 'paid', 'creditloss'])
    .describe(
      'New status. open books an unsent invoice (creates its voucher) without sending it to the customer. paid and creditloss close the receivable without a payment; a received payment is registered with netvisor_register_sales_payment instead.',
    ),
};

export async function setSalesInvoiceStatus(client: UpstreamClient, input: { netvisorKeys: number[]; status: string }) {
  const keys = [...new Set(input.netvisorKeys)];
  await client.post(
    'updatesalesinvoicestatus.nv',
    undefined,
    keys.length === 1 ? { netvisorkey: keys[0], status: input.status } : { netvisorkeylist: keys.join(','), status: input.status },
  );
  return { updated: keys.length, status: input.status };
}

export const setSalesOrderStatusShape = {
  netvisorKeys: z.array(netvisorKey).min(1).max(100).describe('The sales orders.'),
  status: z.enum(SALES_ORDER_STATUSES).describe('New status. If one order cannot change, none is changed.'),
};

export async function setSalesOrderStatus(client: UpstreamClient, input: { netvisorKeys: number[]; status: string }) {
  const keys = [...new Set(input.netvisorKeys)];
  await client.post(
    'updatesalesorderstatus.nv',
    undefined,
    keys.length === 1 ? { netvisorkey: keys[0], status: input.status } : { netvisorkeylist: keys.join(','), status: input.status },
  );
  return { updated: keys.length, status: input.status };
}

export const deleteSalesInvoiceShape = {
  netvisorKey: netvisorKey.describe('The unsent sales invoice, or the undelivered sales order, to delete.'),
  kind: z.enum(['invoice', 'order']).describe('invoice or order.'),
};

/**
 * Only a draft is deleted: an unsent invoice without a voucher, or an undelivered order. The status is read right
 * before the delete; anything sent, booked or with history is refused before anything is sent.
 */
export async function deleteSalesInvoice(client: UpstreamClient, input: { netvisorKey: number; kind: 'invoice' | 'order' }) {
  const doc = field(
    input.kind === 'order'
      ? await client.get('getorder.nv', { netvisorkey: input.netvisorKey })
      : await client.get('getsalesinvoice.nv', { netvisorkey: input.netvisorKey, pdfimage: 'nopdf' }),
    'SalesInvoice',
  );
  if (!textField(doc, 'SalesInvoiceNetvisorKey')) {
    throw new RefusedBeforeSending('not_found', `no sales ${input.kind} with Netvisor key ${input.netvisorKey}.`);
  }
  const status = documentStatus(doc);
  const voucher = textValue(field(doc, 'InvoiceVoucher')) ?? textField(field(doc, 'InvoiceVoucher'), 'NetvisorKey');
  if (input.kind === 'invoice' && (status !== 'unsent' || voucher)) {
    throw new RefusedBeforeSending(
      'not_a_draft',
      `the invoice has status ${status ?? 'unknown'}${voucher ? ' and a voucher' : ''}; only an unsent invoice without a voucher can be deleted. Credit it instead.`,
    );
  }
  if (input.kind === 'order' && status !== 'undelivered') {
    throw new RefusedBeforeSending('not_a_draft', `the order has status ${status ?? 'unknown'}; only an undelivered order can be deleted. Archive it instead.`);
  }
  await client.post('deletesalesinvoice.nv', undefined, input.kind === 'order' ? { orderid: input.netvisorKey } : { invoiceid: input.netvisorKey });
  return { deleted: true, netvisorKey: String(input.netvisorKey), kind: input.kind };
}

export const invoiceSalesOrdersShape = {
  orderNetvisorKeys: z.array(netvisorKey).min(1).max(50).describe('The sales orders to invoice.'),
  invoiceDate: isoDate.optional().describe('Invoice date; default today.'),
  deliveryDate: isoDate.optional().describe('Delivery date of the lines; default the invoice date, or today.'),
  deliveryOnly: z.boolean().optional().describe('Only mark them delivered, without an invoice.'),
};

/**
 * salesorderinvoicing.nv: one `invoicingcustomer` per customer (by the customer's Netvisor key), with every product
 * line of that customer's orders delivered in full (by the line's Netvisor key). The orders, their customers and lines
 * are read right before (getorder.nv). Tried in Netvisor's test environment.
 */
export async function invoiceSalesOrders(
  client: UpstreamClient,
  input: { orderNetvisorKeys: number[]; invoiceDate?: string; deliveryDate?: string; deliveryOnly?: boolean },
) {
  const keys = [...new Set(input.orderNetvisorKeys)];
  const deliveryDate = input.deliveryDate ?? input.invoiceDate ?? todayInFinland();
  const byCustomer = new Map<string, XmlNode[]>();
  for (const key of keys) {
    const order = field(await client.get('getorder.nv', { netvisorkey: key }), 'SalesInvoice');
    if (!textField(order, 'SalesInvoiceNetvisorKey')) {
      throw new RefusedBeforeSending('not_found', `no sales order with Netvisor key ${key}.`);
    }
    const status = documentStatus(order);
    if (status && status !== 'undelivered' && status !== 'delivered') {
      throw new RefusedBeforeSending('not_open', `order ${key} has status ${status}; only an undelivered or delivered order is invoiced.`);
    }
    const customer = textField(order, 'InvoicingCustomerNetvisorKey');
    if (!customer) {
      throw new RefusedBeforeSending('not_found', `the customer of order ${key} could not be read.`);
    }
    const lines = asArray(field(field(field(order, 'InvoiceLines'), 'InvoiceLine'), 'SalesInvoiceProductLine'));
    const lineNodes = lines.map(line => {
      const lineKey = textField(line, 'NetvisorKey');
      const quantity = (textField(line, 'SalesInvoiceProductLineQuantity') ?? '').replace(',', '.');
      if (!lineKey || !/^-?\d+(\.\d+)?$/.test(quantity)) {
        throw new RefusedBeforeSending('lines_unreadable', `the lines of order ${key} could not be read.`);
      }
      // Netvisor needs the delivery date of each line (it refuses the request without one).
      return group('invoicingproductline', [
        el('netvisorkey', lineKey),
        el('deliverydate', deliveryDate, { format: 'ansi' }),
        el('deliveryamount', quantity, { ispostdelivery: 'false' }),
      ])!;
    });
    if (lineNodes.length === 0) {
      throw new RefusedBeforeSending('no_lines', `order ${key} has no product lines.`);
    }
    byCustomer.set(customer, [...(byCustomer.get(customer) ?? []), ...lineNodes]);
  }
  const customers = [...byCustomer].map(
    ([customer, lineNodes]) =>
      group('invoicingcustomer', [
        el('netvisorkey', customer),
        el('invoicedate', input.invoiceDate, { format: 'ansi' }),
        group('invoicingproductlines', lineNodes),
      ])!,
  );
  const answer = await client.post('salesorderinvoicing.nv', xmlDocument(group('salesorderinvoicing', customers)), {
    method: input.deliveryOnly ? 'deliveryonly' : 'billanddelivery',
  });
  // The answer: Replies/Reply with line counts and SalesInvoices/SalesInvoiceID per new invoice.
  const replies = asArray(field(field(answer, 'Replies'), 'Reply'));
  const invoiceKeys = replies.flatMap(r => asArray(field(field(r, 'SalesInvoices'), 'SalesInvoiceID')).map(v => textValue(v)).filter(Boolean));
  return {
    done: true,
    orders: keys.length,
    invoiceNetvisorKeys: invoiceKeys,
    invoicesNote: input.deliveryOnly ? null : 'The new invoices are unsent: Netvisor sends them only when a user does.',
    answer: withoutStatus(answer),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Sales payments

export const listSalesPaymentsShape = {
  fromDate: isoDate.optional(),
  toDate: isoDate.optional(),
  invoiceNetvisorKey: netvisorKey.optional().describe('Only payments of this invoice.'),
  invoiceNumber: shortText(50).optional(),
  unmatchedOnly: z.boolean().optional().describe('Only payments not yet matched to an invoice.'),
  payerName: shortText(100).optional().describe('Payer name contains.'),
};

export async function listSalesPayments(
  client: UpstreamClient,
  input: { fromDate?: string; toDate?: string; invoiceNetvisorKey?: number; invoiceNumber?: string; unmatchedOnly?: boolean; payerName?: string },
) {
  const answer = await client.get('salespaymentlist.nv', {
    begindate: input.fromDate,
    enddate: input.toDate,
    invoicenetvisorkey: input.invoiceNetvisorKey,
    invoicenumber: input.invoiceNumber,
    limitlinkedpayments: input.unmatchedOnly ? 0 : undefined,
    searchbyname: input.payerName,
  });
  const payments = asArray(field(field(answer, 'SalesPaymentList'), 'SalesPayment')).map(p => ({
    netvisorKey: textField(p, 'NetvisorKey'),
    date: nvDate(textField(p, 'Date')),
    amount: nvDecimal(textField(p, 'Sum')),
    payer: textField(p, 'Name'),
    referenceNumber: textField(p, 'ReferenceNumber'),
    invoiceNumber: textField(p, 'InvoiceNumber'),
    invoiceNetvisorKey: textField(field(p, 'InvoiceNumber'), 'NetvisorKey'),
    paymentAccount: textField(p, 'PaymentAccountName'),
    voucherNetvisorKey: textField(p, 'VoucherID'),
  }));
  const { rows, ...limit } = limitRows(payments, 'Narrow the dates.');
  return { currency: 'EUR', payments: rows, count: rows.length, ...limit };
}

export const registerSalesPaymentShape = {
  invoiceNetvisorKey: netvisorKey.describe('The invoice that was paid.'),
  amount: positiveAmount.describe('Amount received, EUR.'),
  paymentDate: isoDate,
  payerName: shortText(250).describe('Who paid (as on the bank statement).'),
  paymentMethod: shortText(100).describe(
    'Where the money came in: the name of a payment method in Netvisor, or the IBAN of the company\'s own bank account (with paymentMethodType bankaccount). It must exist in Netvisor: the company\'s bank accounts are listed by netvisor_list_company_bank_accounts.',
  ),
  paymentMethodType: z.enum(['alternative', 'bankaccount']).optional().describe('alternative (default): paymentMethod is a payment method name; bankaccount: it is the IBAN of the company\'s own account.'),
  allowDuplicate,
};

/**
 * Registers in the books a payment that was received (salespayment.nv). It moves no money. A payment of the same
 * amount on the same day to the same invoice refuses the call, so a repeated call does not register it twice.
 */
export async function registerSalesPayment(
  client: UpstreamClient,
  input: {
    invoiceNetvisorKey: number;
    amount: string;
    paymentDate: string;
    payerName: string;
    paymentMethod: string;
    paymentMethodType?: 'alternative' | 'bankaccount';
    allowDuplicate?: boolean;
  },
) {
  if (!input.allowDuplicate) {
    const existing = await listSalesPayments(client, {
      fromDate: input.paymentDate,
      toDate: input.paymentDate,
      invoiceNetvisorKey: input.invoiceNetvisorKey,
    });
    const same = existing.payments.find(p => toCents(p.amount) === toCents(input.amount));
    if (same) {
      throw new RefusedBeforeSending(
        'possible_duplicate',
        `a payment of the same amount on that day is already registered on the invoice (Netvisor key ${same.netvisorKey}).`,
      );
    }
  }
  const answer = await client.post(
    'salespayment.nv',
    xmlDocument(
      group('salespayment', [
        el('sum', toNvAmount(input.amount), { currency: 'EUR' }),
        // salespayment.dtd allows no format attribute here: the date goes as a bare ISO 8601 date.
        el('paymentdate', input.paymentDate),
        el('targetidentifier', input.invoiceNetvisorKey, { type: 'netvisor', targettype: 'invoice' }),
        el('sourcename', input.payerName),
        el('paymentmethod', input.paymentMethod, { type: input.paymentMethodType ?? 'alternative' }),
      ]),
    ),
  );
  return { registered: true, netvisorKey: insertedKey(answer), amount: input.amount, currency: 'EUR' };
}

export const matchSalesPaymentShape = {
  paymentNetvisorKey: netvisorKey.describe('The sales payment.'),
  invoiceNetvisorKey: netvisorKey.describe('The invoice it pays.'),
  handling: z
    .enum(['normal', 'partialpayment', 'overpayment', 'rounding', 'discount'])
    .optional()
    .describe('How the difference is handled; default normal.'),
};

export async function matchSalesPayment(
  client: UpstreamClient,
  input: { paymentNetvisorKey: number; invoiceNetvisorKey: number; handling?: string },
) {
  const answer = await client.post(
    'matchpayment.nv',
    xmlDocument(
      group('matchpayment', [
        el('handlingtype', input.handling ?? 'normal'),
        el('paymentnetvisorkey', input.paymentNetvisorKey),
        el('invoicenetvisorkey', input.invoiceNetvisorKey),
      ]),
    ),
  );
  return { matched: true, netvisorKey: insertedKey(answer) };
}

export { countryCode };
