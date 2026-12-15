// The embedding surface: the catalog, the keys (never in a result, an error or an audit record), one company per
// instance, the host's policy and acting as a person.
import { describe, expect, it } from 'vitest';
import { FRAGMENT_LENGTH } from '../src/errors.js';
import { createNetvisorGateway, functionLabelProblems, netvisorServerInfo, netvisorToolCatalog } from '../src/gateway.js';
import { mcpToolResult, NETVISOR_TOOLS } from '../src/tools/netvisor.js';
import { BASE, calledUrls, CREDS, failed, gateway, gatewayOptions, ok, stubFetch, texts } from './helpers.js';

/** The tools, by their stable names (see README): 0.1.0, and the two lookups added in 0.2.0. */
const TOOLS_0_1_0 = [
  'check_connection',
  'list_customers', 'get_customers', 'create_customer', 'update_customer',
  'list_vendors', 'get_vendors', 'create_vendor', 'update_vendor',
  'list_products', 'get_products', 'create_product', 'update_product',
  'list_sales_invoices', 'get_sales_invoice', 'get_sales_order', 'create_sales_invoice', 'create_sales_order',
  'create_credit_note', 'match_credit_note', 'set_sales_invoice_status', 'set_sales_order_status', 'delete_sales_draft',
  'invoice_sales_orders', 'list_sales_payments', 'register_sales_payment', 'match_sales_payment',
  'list_purchase_invoices', 'get_purchase_invoice', 'review_purchase_invoice', 'approve_purchase_invoice',
  'comment_purchase_invoice', 'list_purchase_payments',
  'list_vouchers', 'find_vouchers', 'create_voucher', 'list_accounts', 'get_account_balances', 'list_accounting_periods',
  'list_dimensions', 'create_dimension_item', 'rename_dimension_item', 'list_voucher_types', 'list_payment_terms',
  'list_company_bank_accounts', 'list_product_groups',
  'receivables_overview', 'payables_overview', 'profit_and_loss',
];

describe('the catalog', () => {
  it('has the stable tool names', () => {
    expect(netvisorToolCatalog.map(t => t.name).sort()).toEqual([...TOOLS_0_1_0].sort());
  });

  it('marks only the approval for payment as moving money', () => {
    const money = netvisorToolCatalog.filter(t => t.movesMoney).map(t => t.name);
    expect(money).toEqual(['approve_purchase_invoice']);
    for (const tool of netvisorToolCatalog) expect(tool.requiresConfirmation).toBe(tool.movesMoney);
    const approve = netvisorToolCatalog.find(t => t.name === 'approve_purchase_invoice')!;
    expect(approve.functions).toEqual(['payment.approve']);
    expect(approve.description).toMatch(/^MOVES MONEY/);
  });

  it('labels every tool against the shared list of business functions', () => {
    expect(functionLabelProblems(netvisorToolCatalog, netvisorServerInfo.functionsVersion)).toEqual([]);
  });

  it('never offers a tool that changes the chart of accounts, users, rights or bank details', () => {
    const writes = netvisorToolCatalog.flatMap(t => t.upstream.filter(u => u.access === 'write').map(u => u.path));
    for (const path of writes) {
      expect(path).not.toMatch(/^\/(accountlist|accountingedit|edituseraccessrights|senduserinvitation|deleteuseraccessright|payment|invalidatevouchers|deletecustomer|escan)\.nv$|bank/);
    }
    for (const tool of netvisorToolCatalog) {
      expect(JSON.stringify(tool.inputSchema)).not.toMatch(/"(iban|bban|bic|bicswift|bankaccount|bankaccounts|directdebitbankaccount)":/i);
    }
  });

  it('describes every change\'s side effects and company scope, and every read is a GET', () => {
    for (const tool of netvisorToolCatalog) {
      if (tool.riskLevel === 'read') {
        expect(tool.upstream.every(u => u.method === 'GET'), tool.name).toBe(true);
      } else {
        expect(tool.description, tool.name).toMatch(/one company this connection is for/);
      }
    }
  });

  it('gives a fixed form for the overviews and the connection check', () => {
    for (const name of ['receivables_overview', 'payables_overview', 'profit_and_loss', 'check_connection']) {
      expect(netvisorToolCatalog.find(t => t.name === name)?.outputSchema, name).toBeDefined();
    }
  });
});

describe('an answer in a fixed form', () => {
  it('goes to an MCP client as structured content when it fits', () => {
    const tool = NETVISOR_TOOLS.find(t => t.name === 'netvisor_check_connection')!;
    const data = { connected: true, reason: null, message: 'ok', resources: [], missingResources: [] };
    expect(mcpToolResult(tool, data).structuredContent).toEqual(data);
    expect(mcpToolResult(tool, { connected: 'yes' }).isError).toBe(true);
  });
});

describe('the keys', () => {
  const KEYS = [CREDS.customerKey, CREDS.partnerKey];

  function pieces(value: string): string[] {
    const out: string[] = [];
    for (let i = 0; i + FRAGMENT_LENGTH <= value.length; i += 1) out.push(value.slice(i, i + FRAGMENT_LENGTH));
    return out;
  }

  it('are never in a result, also when Netvisor echoes them', async () => {
    const echo = ok(`<Customerlist><Customer><Netvisorkey>1</Netvisorkey><Name>${CREDS.customerKey}</Name><Code>${CREDS.partnerKey}</Code></Customer></Customerlist>`);
    const { gw } = gateway({ 'GET customerlist.nv': { xml: echo } });
    const result = await gw.callTool('list_customers', {});
    const text = JSON.stringify(result);
    for (const key of KEYS) expect(text).not.toContain(key);
  });

  it('are never in an error, also when Netvisor\'s failure text holds them', async () => {
    const { gw } = gateway({
      'GET customerlist.nv': { status: 400, xml: failed(`INVALID_DATA :: bad ${CREDS.customerKey} and ${CREDS.partnerKey}`) },
    });
    const result = await gw.callTool('list_customers', {});
    expect(result.isError).toBe(true);
    expect(result.failure).toEqual({ httpStatus: 400 });
    const text = JSON.stringify(result);
    for (const key of KEYS) for (const piece of pieces(key)) expect(text).not.toContain(piece);
  });

  it('are never in an audit record', async () => {
    const records: unknown[] = [];
    const { gw } = gateway(
      {
        'GET customerlist.nv': { xml: ok('<Customerlist/>') },
        'POST customer.nv': { status: 400, xml: failed(`INVALID_DATA :: ${CREDS.customerKey}`) },
      },
      { policy: { enableWrites: true, disabledTools: [], audit: record => void records.push(record) } },
    );
    await gw.callTool('create_customer', { name: CREDS.partnerKey });
    expect(records.length).toBeGreaterThan(0);
    const text = JSON.stringify(records);
    for (const key of KEYS) for (const piece of pieces(key)) expect(text).not.toContain(piece);
  });

  it('are admitted only when long enough, and a refusal does not quote them', () => {
    const short = 'short-key-1';
    expect(() => createNetvisorGateway(gatewayOptions(stubFetch({}), { customerKey: short }))).toThrow(/key/i);
    try {
      createNetvisorGateway(gatewayOptions(stubFetch({}), { customerKey: short }));
    } catch (error) {
      expect(String((error as Error).message)).not.toContain(short);
    }
  });

  it('and the other connection values are all required, never read from the environment', () => {
    process.env.NETVISOR_ORGANISATION_ID = '7654321-0';
    try {
      for (const name of ['partnerId', 'partnerKey', 'customerId', 'customerKey', 'organisationId', 'baseUrl'] as const) {
        expect(() => createNetvisorGateway(gatewayOptions(stubFetch({}), { [name]: undefined })), name).toThrow(new RegExp(`requires options.${name}`));
      }
    } finally {
      delete process.env.NETVISOR_ORGANISATION_ID;
    }
  });
});

describe('one company per instance', () => {
  it('sends each instance\'s own Business ID and identifiers', async () => {
    const fetchImpl = stubFetch({ 'GET customerlist.nv': { xml: ok('<Customerlist/>') } });
    const a = createNetvisorGateway(gatewayOptions(fetchImpl, { organisationId: '1111111-1', customerId: 'Fake_Customer_A_000000' }));
    const b = createNetvisorGateway(gatewayOptions(fetchImpl, { organisationId: '2222222-2', customerId: 'Fake_Customer_B_000000' }));
    await a.callTool('list_customers', {});
    await b.callTool('list_customers', {});
    const sent = fetchImpl.mock.calls.map(c => c[1]!.headers as Record<string, string>);
    expect(sent.map(h => h['X-Netvisor-Organisation-ID'])).toEqual(['1111111-1', '2222222-2']);
    expect(sent.map(h => h['X-Netvisor-Authentication-CustomerId'])).toEqual(['Fake_Customer_A_000000', 'Fake_Customer_B_000000']);
  });

  it('takes no company context from the input', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('list_customers', { organisationId: '9999999-9' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('the host\'s policy', () => {
  it('can turn writes off', async () => {
    const { gw, fetchImpl } = gateway({}, { policy: { enableWrites: false, disabledTools: [] } });
    const result = await gw.callTool('create_customer', { name: 'Alfa Oy' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('can disable a tool', async () => {
    const { gw } = gateway({}, { policy: { enableWrites: true, disabledTools: ['approve_purchase_invoice'] } });
    expect(gw.tools.map(t => t.name)).not.toContain('approve_purchase_invoice');
  });
});

describe('acting as a person', () => {
  it('is refused: Netvisor\'s API identifiers belong to one user', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('list_customers', {}, { actAs: { email: 'person@example.test' } } as never);
    expect(result.isError).toBe(true);
    expect(result.actAsRefused).toBe('not_permitted');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('an unknown tool or bad input', () => {
  it('sends nothing', async () => {
    const { gw, fetchImpl } = gateway({});
    expect((await gw.callTool('pay_everyone', {})).isError).toBe(true);
    expect((await gw.callTool('get_sales_invoice', { netvisorKey: -1 })).isError).toBe(true);
    expect(calledUrls(fetchImpl)).toEqual([]);
    expect(texts(await gw.callTool('get_sales_invoice', {}))[0]).toMatch(/Invalid input/);
  });

  it('a base URL outside Netvisor is refused unless the host allows it', () => {
    expect(() => createNetvisorGateway(gatewayOptions(stubFetch({}), { baseUrl: 'https://evil.example' }))).toThrow(/netvisor.fi/);
    expect(BASE.startsWith('http://127.0.0.1')).toBe(true);
  });
});
