// Live probe against a Netvisor company (normally the test environment): the connection check, every read tool, and
// one change that is set back. Prints only each tool's name, whether it worked and the size of its answer, never a
// value from Netvisor and never a key.
//
//   NETVISOR_PARTNER_ID=... NETVISOR_PARTNER_KEY=... NETVISOR_CUSTOMER_ID=... NETVISOR_CUSTOMER_KEY=... \
//   NETVISOR_ORGANISATION_ID=... NETVISOR_BASE_URL=https://isvapi.netvisor.fi npx tsx scripts/live-probe.ts
//
// The change: a comment on the first customer's card is set to a marker and then back to what it was.
import { createNetvisorGateway, type GatewayToolResult } from '../src/gateway.js';

const env = process.env;
const need = ['NETVISOR_PARTNER_ID', 'NETVISOR_PARTNER_KEY', 'NETVISOR_CUSTOMER_ID', 'NETVISOR_CUSTOMER_KEY', 'NETVISOR_ORGANISATION_ID'];
const missing = need.filter(name => !env[name]);
if (missing.length) {
  console.error(`Missing ${missing.join(', ')}.`);
  process.exit(2);
}

const gw = createNetvisorGateway({
  partnerId: env.NETVISOR_PARTNER_ID!,
  partnerKey: env.NETVISOR_PARTNER_KEY!,
  customerId: env.NETVISOR_CUSTOMER_ID!,
  customerKey: env.NETVISOR_CUSTOMER_KEY!,
  organisationId: env.NETVISOR_ORGANISATION_ID!,
  baseUrl: env.NETVISOR_BASE_URL ?? 'https://isvapi.netvisor.fi',
  sender: env.NETVISOR_SENDER ?? 'mcp-server-netvisor',
  policy: { enableWrites: true, disabledTools: [] },
});

const failures: string[] = [];

/** The size of an answer: the number of entries in each list at its top level. */
function size(data: unknown): string {
  if (!data || typeof data !== 'object') return '';
  return Object.entries(data as Record<string, unknown>)
    .filter(([, v]) => Array.isArray(v))
    .map(([k, v]) => `${k}=${(v as unknown[]).length}`)
    .join(' ');
}

async function call(name: string, input: Record<string, unknown> = {}): Promise<GatewayToolResult> {
  const result = await gw.callTool(name, input as never, { caller: 'live-probe' });
  const head = result.isError ? `ERROR ${(result.content[0]?.text ?? '').replace(/\s+/g, ' ').slice(0, 160)}` : `ok ${size(result.structuredContent)}`;
  console.log(`${name.padEnd(28)} ${head}`);
  if (result.isError) failures.push(name);
  return result;
}

const data = (r: GatewayToolResult) => (r.structuredContent ?? {}) as Record<string, any>;
const year = new Date().getUTCFullYear();
const from = `${year}-01-01`;
const to = `${year}-12-31`;

await call('check_connection');
const customers = data(await call('list_customers'));
const firstCustomer = customers.customers?.[0]?.netvisorKey;
if (firstCustomer) await call('get_customers', { netvisorKeys: [firstCustomer] });
const vendors = data(await call('list_vendors'));
if (vendors.vendors?.[0]) await call('get_vendors', { netvisorKeys: [vendors.vendors[0].netvisorKey] });
const products = data(await call('list_products'));
if (products.products?.[0]) await call('get_products', { netvisorKeys: [products.products[0].netvisorKey] });
const invoices = data(await call('list_sales_invoices'));
if (invoices.invoices?.[0]) await call('get_sales_invoice', { netvisorKey: invoices.invoices[0].netvisorKey });
const orders = data(await call('list_sales_invoices', { kind: 'orders' }));
if (orders.invoices?.[0]) await call('get_sales_order', { netvisorKey: orders.invoices[0].netvisorKey });
await call('list_sales_payments');
const purchases = data(await call('list_purchase_invoices'));
if (purchases.invoices?.[0]) await call('get_purchase_invoice', { netvisorKey: purchases.invoices[0].netvisorKey, includeHistory: true });
await call('list_purchase_payments');
const vouchers = data(await call('list_vouchers', { fromDate: from, toDate: to }));
await call('find_vouchers', { fromDate: from, toDate: to, amount: vouchers.vouchers?.[0]?.lines?.[0]?.amount ?? '1.00' });
await call('list_accounts');
await call('get_account_balances', { dates: [`${year}-06-30`, `${year}-11-30`] });
await call('list_accounting_periods');
await call('list_dimensions');
await call('list_voucher_types');
await call('list_payment_terms');
await call('receivables_overview');
await call('payables_overview');
await call('profit_and_loss');

// One change, set back.
if (firstCustomer) {
  const card = data(await gw.callTool('get_customers', { netvisorKeys: [firstCustomer] }));
  const original: string | undefined = card.Customer?.CustomerAdditionalInformation?.Comment || undefined;
  await call('update_customer', { netvisorKey: firstCustomer, comment: 'live-probe marker' });
  const after = data(await gw.callTool('get_customers', { netvisorKeys: [firstCustomer] }));
  const changed = after.Customer?.CustomerAdditionalInformation?.Comment === 'live-probe marker';
  console.log(`${'change visible'.padEnd(28)} ${changed ? 'ok' : 'NOT SEEN'}`);
  if (!changed) failures.push('change visible');
  await call('update_customer', { netvisorKey: firstCustomer, comment: original ?? '' });
}

// A draft sales invoice, created and deleted again.
const product = products.products?.find((p: { code?: string | null }) => p.code);
if (firstCustomer && product) {
  const today = new Date().toISOString().slice(0, 10);
  const created = data(
    await call('create_sales_invoice', {
      customerNetvisorKey: firstCustomer,
      date: today,
      privateComment: 'live-probe draft, deleted right after',
      lines: [{ productCode: product.code, quantity: '1', unitPrice: '1.00', vatPercent: '25.5' }],
      allowDuplicate: true,
    }),
  );
  if (created.netvisorKey) {
    await call('get_sales_invoice', { netvisorKey: created.netvisorKey });
    await call('delete_sales_draft', { netvisorKey: created.netvisorKey, kind: 'invoice' });
  }
}


// ---------------------------------------------------------------------------------------------------------------
// Every other change, once, set back where Netvisor lets it be. Records made here are named "Duks probe" so a rerun
// finds them again; the duplicate guards refuse a second one, and the probe then uses the one it finds.

const PROBE = 'Duks probe';
const notes: string[] = [];
/** The first string value found under a key, anywhere in an answer. */
function firstText(value: unknown, key: string): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k.toLowerCase() === key.toLowerCase() && typeof v === 'string' && v) return v;
    if (k.toLowerCase() === key.toLowerCase() && v && typeof v === 'object' && typeof (v as any).value === 'string') return (v as any).value;
    const found = firstText(v, key);
    if (found) return found;
  }
  return undefined;
}
const keyFromRefusal = (r: GatewayToolResult) => /Netvisor key (\d+)/.exec(r.content[0]?.text ?? '')?.[1];
async function createOrReuse(name: string, input: Record<string, unknown>): Promise<string | undefined> {
  const r = await gw.callTool(name, input as never, { caller: 'live-probe' });
  if (!r.isError) {
    console.log(`${name.padEnd(28)} ok`);
    return data(r).netvisorKey;
  }
  const reused = keyFromRefusal(r);
  console.log(`${name.padEnd(28)} ${reused ? 'refused as duplicate (guard works), reusing' : 'ERROR ' + (r.content[0]?.text ?? '').slice(0, 160)}`);
  if (!reused) failures.push(name);
  return reused;
}

// Customer and vendor: created once (Netvisor's API cannot delete them), then changed and changed back.
const probeCustomer = await createOrReuse('create_customer', { name: `${PROBE} customer`, businessId: '0000000-0', streetAddress: 'Testikatu 1', postCode: '00100', city: 'Helsinki', country: 'FI' });
const probeVendor = await createOrReuse('create_vendor', { name: `${PROBE} vendor`, businessId: '0000000-0', address: 'Testikatu 1', postCode: '00100', city: 'Helsinki', country: 'FI' });
if (probeVendor) {
  await call('update_vendor', { netvisorKey: Number(probeVendor), comment: 'changed by the probe' });
  await call('update_vendor', { netvisorKey: Number(probeVendor), comment: '' });
}

// Product: created once, renamed and renamed back.
const groups = data(await call('list_product_groups'));
await call('list_company_bank_accounts');
const groupName = firstText(groups, 'Translation');
let probeProduct: string | undefined;
if (groupName) {
  probeProduct = await createOrReuse('create_product', { name: `${PROBE} product`, code: 'DUKS-PROBE', group: groupName, unitPrice: '1.00', defaultVatPercent: '25.5' });
  if (probeProduct) {
    await call('update_product', { netvisorKey: Number(probeProduct), name: `${PROBE} product (renamed)` });
    await call('update_product', { netvisorKey: Number(probeProduct), name: `${PROBE} product` });
  }
} else notes.push('create_product: no product group found');

// Dimension item: added once, renamed and renamed back.
const dimensions = data(await gw.callTool('list_dimensions', {}));
const dimensionName = firstText(dimensions, 'Name') ?? 'Projekti';
{
  const r = await gw.callTool('create_dimension_item', { dimension: dimensionName, item: `${PROBE} item` }, { caller: 'live-probe' });
  console.log(`${'create_dimension_item'.padEnd(28)} ${r.isError ? 'ERROR ' + (r.content[0]?.text ?? '').slice(0, 160) : 'ok'}`);
  if (r.isError && !(r.content[0]?.text ?? '').includes('reason=not_found')) failures.push('create_dimension_item');
  if (r.isError) notes.push(`create_dimension_item failed: the dimension "${dimensionName}" must exist in Netvisor (none is set up in this company?)`);
  const renamed = r.isError ? undefined : await call('rename_dimension_item', { dimension: dimensionName, item: `${PROBE} item`, newItem: `${PROBE} item (renamed)` });
  if (renamed && !renamed.isError) await call('rename_dimension_item', { dimension: dimensionName, item: `${PROBE} item (renamed)`, newItem: `${PROBE} item` });
}

// Voucher: posted and reversed with the opposite voucher.
const accounts = data(await gw.callTool('list_accounts', {})).accounts as Array<{ number: string; type: string }>;
const pair = accounts.filter(a => /^19\d\d$/.test(a.number)).slice(0, 2);
const voucherType = firstText(data(await gw.callTool('list_voucher_types', {})), 'abbreviation');
if (pair.length === 2 && voucherType) {
  const today = new Date().toISOString().slice(0, 10);
  const v = await call('create_voucher', { date: today, voucherType, description: `${PROBE} voucher`, lines: [{ account: pair[0]!.number, amount: '1.00' }, { account: pair[1]!.number, amount: '-1.00' }], allowDuplicate: true });
  if (!v.isError) await call('create_voucher', { date: today, voucherType, description: `${PROBE} voucher reversed`, lines: [{ account: pair[0]!.number, amount: '-1.00' }, { account: pair[1]!.number, amount: '1.00' }], allowDuplicate: true });
} else notes.push('create_voucher: no two 19xx accounts or no voucher type');

// Sales: an order invoiced and the invoice deleted; an invoice booked, paid and credited.
const productCode = 'DUKS-PROBE';
const customerKey = probeCustomer ? Number(probeCustomer) : firstCustomer;
const today = new Date().toISOString().slice(0, 10);
const line = { productCode, quantity: '1', unitPrice: '1.00', vatPercent: '25.5' };
if (customerKey && probeProduct) {
  const order = data(await call('create_sales_order', { customerNetvisorKey: customerKey, date: today, lines: [line], allowDuplicate: true }));
  if (order.netvisorKey) {
    await call('set_sales_order_status', { netvisorKeys: [Number(order.netvisorKey)], status: 'delivered' });
    await call('set_sales_order_status', { netvisorKeys: [Number(order.netvisorKey)], status: 'undelivered' });
    const billed = data(await call('invoice_sales_orders', { orderNetvisorKeys: [Number(order.netvisorKey)], invoiceDate: today }));
    for (const k of (billed.invoiceNetvisorKeys ?? []) as string[]) await call('delete_sales_draft', { netvisorKey: Number(k), kind: 'invoice' });
    await call('set_sales_order_status', { netvisorKeys: [Number(order.netvisorKey)], status: 'archived' });
  }
  const inv = data(await call('create_sales_invoice', { customerNetvisorKey: customerKey, date: today, lines: [line], allowDuplicate: true }));
  if (inv.netvisorKey) {
    const key = Number(inv.netvisorKey);
    await call('set_sales_invoice_status', { netvisorKeys: [key], status: 'open' });
    const banks = data(await gw.callTool('list_company_bank_accounts', {}));
    const iban = firstText(banks, 'IBAN');
    const pay = await call('register_sales_payment', { invoiceNetvisorKey: key, amount: inv.total, paymentDate: today, payerName: `${PROBE} payer`, paymentMethod: iban ?? 'Käteinen', paymentMethodType: iban ? 'bankaccount' : 'alternative' });
    if (pay.isError) notes.push('register_sales_payment refused (see the error above)');
    const credit = data(await call('create_credit_note', { creditedInvoiceNetvisorKey: key, date: today, matchToInvoice: false, allowDuplicate: true }));
    if (credit.netvisorKey) await call('match_credit_note', { creditNoteNetvisorKey: Number(credit.netvisorKey), invoiceNetvisorKey: key });
  }
  const payments = data(await gw.callTool('list_sales_payments', { unmatchedOnly: true }));
  if (!(payments.payments ?? []).length) notes.push('match_sales_payment: no unmatched payment to match; not run');
} else notes.push('sales changes: no probe customer or product');

// Purchase invoice: a comment, and a review of one invoice that waits for review (Netvisor cannot set either back).
const waiting = data(await gw.callTool('list_purchase_invoices', { approvalStatus: 'open' }));
const purchaseKey = (waiting.invoices ?? [])[0]?.netvisorKey;
if (purchaseKey) {
  await call('comment_purchase_invoice', { netvisorKey: Number(purchaseKey), comment: `${PROBE} comment` });
  const review = await gw.callTool('review_purchase_invoice', { netvisorKey: Number(purchaseKey), decision: 'approved' }, { caller: 'live-probe' });
  const reviewText = review.content[0]?.text ?? '';
  if (!review.isError) console.log(`${'review_purchase_invoice'.padEnd(28)} ok`);
  else if (reviewText.includes('not_in_circulation')) {
    console.log(`${'review_purchase_invoice'.padEnd(28)} refused by Netvisor: the integration user is not on the invoice's circulation (expected in a company without circulation lists)`);
    notes.push('review_purchase_invoice: needs the integration user on the circulation list in Netvisor');
  } else {
    console.log(`${'review_purchase_invoice'.padEnd(28)} ERROR ${reviewText.slice(0, 160)}`);
    failures.push('review_purchase_invoice');
  }
}
notes.push('approve_purchase_invoice: not run, since Netvisor cannot set an approval for payment back');
for (const note of notes) console.log(`note: ${note}`);

console.log(failures.length ? `\nFailed: ${failures.join(', ')}` : '\nAll worked.');
process.exit(failures.length ? 1 : 0);
