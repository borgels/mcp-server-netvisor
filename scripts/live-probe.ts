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

console.log(failures.length ? `\nFailed: ${failures.join(', ')}` : '\nAll worked.');
process.exit(failures.length ? 1 : 0);
