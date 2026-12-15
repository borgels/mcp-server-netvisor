// The domain tools against a mocked Netvisor, with made-up data: what they send, what they refuse before sending,
// and the sums in the overviews.
import { describe, expect, it } from 'vitest';
import type { GatewayJsonObject } from '../src/gateway.js';
import { calledUrls, failed, gateway, ok, postedBody, texts } from './helpers.js';

const salesRow = (key: number, customer: number, name: string, due: string, open: string, status = 'open') => `
  <SalesInvoice><NetvisorKey>${key}</NetvisorKey><InvoiceNumber>${1000 + key}</InvoiceNumber>
  <Invoicedate format="ansi">2026-01-01</Invoicedate><InvoiceDueDate format="ansi">${due}</InvoiceDueDate>
  <InvoiceStatus substatus="${status}" isincollection="0">${status}</InvoiceStatus><CustomerNetvisorKey>${customer}</CustomerNetvisorKey>
  <CustomerCode>C${customer}</CustomerCode><CustomerName>${name}</CustomerName><ReferenceNumber>123</ReferenceNumber>
  <InvoiceSum>${open}</InvoiceSum><OpenSum>${open}</OpenSum></SalesInvoice>`;

describe('receivables_overview', () => {
  it('sums what customers owe, ages it and puts the most overdue first', async () => {
    const { gw } = gateway({
      'GET salesinvoicelist.nv': url =>
        url.searchParams.get('invoicestatus') === 'open'
          ? {
              xml: ok(
                `<SalesInvoiceList>${salesRow(1, 10, 'Alfa Oy', '2026-03-10', '100,00')}${salesRow(2, 11, 'Beta Oy', '2026-01-01', '1 250,50')}${salesRow(3, 10, 'Alfa Oy', '2026-02-20', '50,25')}</SalesInvoiceList>`,
              ),
            }
          : { xml: ok(`<SalesInvoiceList>${salesRow(2, 11, 'Beta Oy', '2026-01-01', '1 250,50', 'overdue')}${salesRow(4, 12, 'Gamma Oy', '2025-10-01', '0,00')}</SalesInvoiceList>`) },
    });
    const result = await gw.callTool('receivables_overview', { asOf: '2026-03-01' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, any>;
    expect(data.totalOpen).toBe('1400.75');
    expect(data.totalOverdue).toBe('1300.75');
    expect(data.ageing.notDue).toEqual({ count: 1, amount: '100.00' });
    expect(data.ageing.days1to30).toEqual({ count: 1, amount: '50.25' });
    expect(data.ageing.days31to60).toEqual({ count: 1, amount: '1250.50' });
    expect(data.customers.map((c: any) => c.customerName)).toEqual(['Beta Oy', 'Alfa Oy']);
    expect(data.customers[1]).toMatchObject({ open: '150.25', overdue: '50.25', invoices: 2, overdueInvoices: 1, oldestDueDate: '2026-02-20' });
    expect(data.overdueInvoices[0]).toMatchObject({ number: '1002', daysOverdue: 59, open: '1250.50' });
  });
});

describe('payables_overview', () => {
  it('splits unpaid purchase invoices by approval and due date', async () => {
    const detail = (key: number, due: string, status: string, amount: string, paid = '0,00') => `
      <PurchaseInvoice><PurchaseInvoiceNetvisorKey>${key}</PurchaseInvoiceNetvisorKey><PurchaseInvoiceNumber>P${key}</PurchaseInvoiceNumber>
      <PurchaseInvoiceDate format="ansi">2026-01-01</PurchaseInvoiceDate><PurchaseInvoiceDueDate format="ansi">${due}</PurchaseInvoiceDueDate>
      <PurchaseInvoiceAmount>${amount}</PurchaseInvoiceAmount><PurchaseInvoicePaidAmount>${paid}</PurchaseInvoicePaidAmount>
      <ApprovalStatus>${status}</ApprovalStatus><VendorName>Toimittaja ${key}</VendorName><IsAccounted>False</IsAccounted></PurchaseInvoice>`;
    const { gw, fetchImpl } = gateway({
      'GET purchaseinvoicelist.nv': {
        xml: ok(
          '<PurchaseInvoiceList>' +
            [1, 2, 3].map(k => `<PurchaseInvoice><NetvisorKey>${k}</NetvisorKey><OpenSum>${k * 100},0000</OpenSum></PurchaseInvoice>`).join('') +
            '</PurchaseInvoiceList>',
        ),
      },
      'GET getpurchaseinvoice.nv': {
        xml: ok(
          `<PurchaseInvoices>${detail(1, '2026-02-01', 'open', '100,00')}${detail(2, '2026-03-05', 'approved', '200,00')}${detail(3, '2026-04-30', 'accepted', '300,00')}</PurchaseInvoices>`,
        ),
      },
    });
    const result = await gw.callTool('payables_overview', { asOf: '2026-03-01' });
    const data = result.structuredContent as Record<string, any>;
    expect(data.totalUnpaid).toBe('600.00');
    expect(data.waitingForReview).toEqual({ count: 1, amount: '100.00' });
    expect(data.reviewedNotApproved).toEqual({ count: 1, amount: '200.00' });
    expect(data.approvedForPayment).toEqual({ count: 1, amount: '300.00' });
    expect(data.overdue).toEqual({ count: 1, amount: '100.00' });
    expect(data.dueSoon).toEqual({ count: 1, amount: '200.00' });
    expect(data.invoices.map((i: any) => i.daysToDue)).toEqual([-28, 4, 60]);
    // The details are read in one request for all keys.
    expect(calledUrls(fetchImpl).filter(u => u.startsWith('GET getpurchaseinvoice.nv'))).toEqual([
      'GET getpurchaseinvoice.nv?netvisorkeylist=1,2,3&omitattachments=true',
    ]);
  });
});

describe('profit_and_loss', () => {
  const voucher = (account: string, sum: string) =>
    `<Voucher><NetvisorKey>1</NetvisorKey><VoucherDate>1.2.2026</VoucherDate><VoucherLine><LineSum>${sum}</LineSum><AccountNumber>${account}</AccountNumber></VoucherLine><VoucherLine><LineSum>${sum.startsWith('-') ? sum.slice(1) : `-${sum}`}</LineSum><AccountNumber>1700</AccountNumber></VoucherLine></Voucher>`;

  it('compares with the same calendar period a year earlier, also after an 18-month fiscal period', async () => {
    const { gw, fetchImpl } = gateway({
      'GET accountingperiodlist.nv': {
        xml: ok(
          '<AccountingPeriodList><Period><NetvisorKey>1</NetvisorKey><Name>2024-2025</Name><BeginDate format="ansi">1.7.2024</BeginDate><EndDate format="ansi">31.12.2025</EndDate></Period>' +
            '<Period><NetvisorKey>2</NetvisorKey><Name>2026</Name><BeginDate format="ansi">1.1.2026</BeginDate><EndDate format="ansi">31.12.2026</EndDate></Period></AccountingPeriodList>',
        ),
      },
      'GET accountingledger.nv': url =>
        url.searchParams.get('startdate') === '2026-01-01'
          ? { xml: ok(`<Vouchers>${voucher('3000', '-1000,00')}${voucher('4000', '300,00')}${voucher('5000', '200,00')}${voucher('9400', '50,00')}</Vouchers>`) }
          : { xml: ok(`<Vouchers>${voucher('3000', '-800,00')}${voucher('7600', '100,00')}</Vouchers>`) },
    });
    const result = await gw.callTool('profit_and_loss', { fromDate: '2026-01-01', toDate: '2026-02-28' });
    expect(result.isError).toBeUndefined();
    const data = result.structuredContent as Record<string, any>;
    // The previous fiscal period is 18 months long; the comparison is still January-February a year earlier.
    expect(data.comparison).toEqual({ from: '2025-01-01', to: '2025-02-28' });
    expect(data.totals).toEqual({
      revenue: '1000.00',
      materialsAndServices: '300.00',
      personnel: '200.00',
      otherOperatingExpenses: '0.00',
      financialItemsAndTaxes: '50.00',
      result: '450.00',
    });
    expect(data.comparisonTotals.result).toBe('700.00');
    expect(data.accounts.find((a: any) => a.account === '3000')).toEqual({ account: '3000', amount: '-1000.00', comparisonAmount: '-800.00' });
    // Only income statement accounts are read.
    expect(calledUrls(fetchImpl).filter(u => u.includes('accountingledger'))[0]).toContain('accountnumberstart=3000&accountnumberend=9999');
  });
});

const voucherTypes = {
  xml: ok(
    '<VoucherTypeList><VoucherTypes><VoucherType><NetvisorKey>1</NetvisorKey><Abbreviation>MU</Abbreviation><Name>Muistiotosite</Name></VoucherType></VoucherTypes></VoucherTypeList>',
  ),
};

describe('vouchers', () => {
  it('refuses lines that do not add up to zero, before anything is sent', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_voucher', {
      date: '2026-02-01',
      voucherType: 'MU',
      description: 'Siirto',
      lines: [
        { account: '1910', amount: '100.00' },
        { account: '1700', amount: '-90.00' },
      ],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/add up to zero.*10\.00/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses the same voucher twice and posts in the DTD\'s order', async () => {
    const existing = ok(
      '<Vouchers><Voucher><NetvisorKey>9</NetvisorKey><VoucherNumber>4</VoucherNumber><VoucherDate>1.2.2026</VoucherDate><VoucherDescription>Siirto</VoucherDescription>' +
        '<VoucherLine><LineSum>100,00</LineSum><AccountNumber>1910</AccountNumber></VoucherLine><VoucherLine><LineSum>-100,00</LineSum><AccountNumber>1700</AccountNumber></VoucherLine></Voucher></Vouchers>',
    );
    const input: GatewayJsonObject = {
      date: '2026-02-01',
      voucherType: 'MU',
      description: 'Siirto',
      lines: [
        { account: '1910', amount: '100.00', description: 'Pankki' },
        { account: '1700', amount: '-100.00', dimensions: [{ name: 'Projekti', item: 'Alfa' }] },
      ],
    };
    const dup = gateway({ 'GET vouchertypelist.nv': voucherTypes, 'GET accountingledger.nv': { xml: existing } });
    const refused = await dup.gw.callTool('create_voucher', input);
    expect(refused.isError).toBe(true);
    expect(texts(refused)[0]).toMatch(/possible_duplicate.*Netvisor key 9/);
    expect(calledUrls(dup.fetchImpl).some(u => u.startsWith('POST'))).toBe(false);

    const fresh = gateway({
      'GET vouchertypelist.nv': voucherTypes,
      'GET accountingledger.nv': { xml: ok('<Vouchers/>') },
      'POST accounting.nv': { xml: ok('<Replies><InsertedDataIdentifier>77</InsertedDataIdentifier></Replies>') },
    });
    const created = await fresh.gw.callTool('create_voucher', input);
    expect(created.structuredContent).toMatchObject({ created: true, netvisorKey: '77' });
    expect(postedBody(fresh.fetchImpl, 'accounting.nv')).toBe(
      '<root><voucher><calculationmode>gross</calculationmode><voucherdate format="ansi">2026-02-01</voucherdate><description>Siirto</description><voucherclass>Muistiotosite</voucherclass>' +
        '<voucherline><linesum type="gross">100.00</linesum><description>Pankki</description><accountnumber>1910</accountnumber><vatpercent vatcode="NONE">0</vatpercent></voucherline>' +
        '<voucherline><linesum type="gross">-100.00</linesum><accountnumber>1700</accountnumber><vatpercent vatcode="NONE">0</vatpercent><dimension><dimensionname>Projekti</dimensionname><dimensionitem>Alfa</dimensionitem></dimension></voucherline></voucher></root>',
    );
  });

  it('finds a voucher by words and amount', async () => {
    const { gw } = gateway({
      'GET accountingledger.nv': {
        xml: ok(
          '<Vouchers>' +
            '<Voucher><NetvisorKey>1</NetvisorKey><VoucherDescription>Vuokra helmikuu</VoucherDescription><VoucherLine><LineSum>1 240,00</LineSum><AccountNumber>7000</AccountNumber></VoucherLine></Voucher>' +
            '<Voucher><NetvisorKey>2</NetvisorKey><VoucherDescription>Vuokra maaliskuu</VoucherDescription><VoucherLine><LineSum>1 300,00</LineSum><AccountNumber>7000</AccountNumber></VoucherLine></Voucher>' +
            '</Vouchers>',
        ),
      },
    });
    const result = await gw.callTool('find_vouchers', { fromDate: '2026-01-01', toDate: '2026-12-31', text: 'vuokra', amount: '-1240.00' });
    const data = result.structuredContent as Record<string, any>;
    expect(data.count).toBe(1);
    expect(data.vouchers[0].netvisorKey).toBe('1');
  });
});

describe('sales invoices', () => {
  const line = { productCode: 'P-1', quantity: '2', unitPrice: '10.00', vatPercent: '25.5' };

  it('are created unsent, from the customer card, with the customer\'s default payment term', async () => {
    const { gw, fetchImpl } = gateway({
      'GET salesinvoicelist.nv': { xml: ok('<SalesInvoiceList/>') },
      'GET getcustomer.nv': {
        xml: ok('<Customer><CustomerAdditionalInformation><DefaultPaymentTerm NetvisorKey="3">14 pv</DefaultPaymentTerm></CustomerAdditionalInformation></Customer>'),
      },
      'POST salesinvoice.nv': { xml: ok('<Replies><InsertedDataIdentifier>501</InsertedDataIdentifier></Replies>') },
    });
    const result = await gw.callTool('create_sales_invoice', { customerNetvisorKey: 42, date: '2026-03-02', lines: [line] });
    expect(result.structuredContent).toEqual({ created: true, netvisorKey: '501', status: 'unsent', total: '25.10', currency: 'EUR' });
    const body = postedBody(fetchImpl, 'salesinvoice.nv');
    expect(body).toContain('<salesinvoicestatus type="netvisor">unsent</salesinvoicestatus>');
    expect(body).toContain('<invoicingcustomeridentifier type="netvisor">42</invoicingcustomeridentifier>');
    expect(body).toContain('<paymentterm type="netvisor">3</paymentterm>');
    expect(body).toContain('<salesinvoiceamount>25.10</salesinvoiceamount>');
    expect(body).not.toMatch(/invoicingcustomername|address/);
    // Element order as in salesinvoice.dtd.
    const order = ['salesinvoicedate', 'salesinvoiceamount', 'invoicetype', 'salesinvoicestatus', 'invoicingcustomeridentifier', 'paymentterm', 'invoicelines'];
    const at = order.map(name => body.indexOf(`<${name}`));
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  it('are refused when the customer has one with the same total that day', async () => {
    const { gw, fetchImpl } = gateway({
      'GET salesinvoicelist.nv': { xml: ok(`<SalesInvoiceList>${salesRow(8, 42, 'Alfa Oy', '2026-03-16', '25,10', 'unsent')}</SalesInvoiceList>`) },
    });
    const result = await gw.callTool('create_sales_invoice', { customerNetvisorKey: 42, date: '2026-03-02', dueDate: '2026-03-16', lines: [line] });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/possible_duplicate/);
    expect(calledUrls(fetchImpl).some(u => u.startsWith('POST'))).toBe(false);
  });

  it('are deleted only as drafts, checked right before', async () => {
    const invoice = (status: string, voucher = '') =>
      ok(`<SalesInvoice><SalesInvoiceNetvisorKey>5</SalesInvoiceNetvisorKey><InvoiceStatus status="${status}">A label in the interface language</InvoiceStatus><InvoiceVoucher NetvisorKey="${voucher}">${voucher}</InvoiceVoucher></SalesInvoice>`);
    for (const [status, voucher] of [
      ['open', ''],
      ['unsent', '12'],
    ] as const) {
      const { gw, fetchImpl } = gateway({ 'GET getsalesinvoice.nv': { xml: invoice(status, voucher) } });
      const result = await gw.callTool('delete_sales_draft', { netvisorKey: 5, kind: 'invoice' });
      expect(result.isError).toBe(true);
      expect(texts(result)[0]).toMatch(/not_a_draft/);
      expect(calledUrls(fetchImpl).some(u => u.startsWith('POST'))).toBe(false);
    }
    const { gw, fetchImpl } = gateway({ 'GET getsalesinvoice.nv': { xml: invoice('unsent') }, 'POST deletesalesinvoice.nv': { xml: ok() } });
    const result = await gw.callTool('delete_sales_draft', { netvisorKey: 5, kind: 'invoice' });
    expect(result.isError).toBeUndefined();
    expect(calledUrls(fetchImpl)).toContain('POST deletesalesinvoice.nv?invoiceid=5');
  });

  it('are credited with negative lines and matched to the invoice', async () => {
    const original = ok(
      '<SalesInvoice><SalesInvoiceNetvisorKey>5</SalesInvoiceNetvisorKey><SalesInvoiceNumber>1005</SalesInvoiceNumber><InvoiceStatus status="overdue">Due for payment</InvoiceStatus>' +
        '<InvoicingCustomerNetvisorKey>42</InvoicingCustomerNetvisorKey><InvoiceLines><InvoiceLine><SalesInvoiceProductLine>' +
        '<productidentifier type="customer">P-1</productidentifier><ProductName>Tuote</ProductName><ProductUnitPrice>10,00</ProductUnitPrice>' +
        '<ProductVatPercentage vatcode="KOMY">25,5</ProductVatPercentage><SalesInvoiceProductLineQuantity>2</SalesInvoiceProductLineQuantity>' +
        '</SalesInvoiceProductLine></InvoiceLine></InvoiceLines></SalesInvoice>',
    );
    const { gw, fetchImpl } = gateway({
      'GET getsalesinvoice.nv': { xml: original },
      'GET salesinvoicelist.nv': { xml: ok('<SalesInvoiceList/>') },
      'POST salesinvoice.nv': { xml: ok('<Replies><InsertedDataIdentifier>6</InsertedDataIdentifier></Replies>') },
      'POST matchcreditnote.nv': { xml: ok('<Replies><InsertedDataIdentifier>1</InsertedDataIdentifier></Replies>') },
    });
    const result = await gw.callTool('create_credit_note', { creditedInvoiceNetvisorKey: 5, date: '2026-03-03' });
    expect(result.structuredContent).toMatchObject({ created: true, netvisorKey: '6', matchedToInvoice: true, total: '-25.10' });
    const body = postedBody(fetchImpl, 'salesinvoice.nv');
    expect(body).toContain('<salesinvoiceproductlinequantity>-2</salesinvoiceproductlinequantity>');
    expect(body).toContain('<salesinvoiceamount>-25.10</salesinvoiceamount>');
    expect(postedBody(fetchImpl, 'matchcreditnote.nv')).toBe(
      '<root><matchcreditnote><creditnotenetvisorkey>6</creditnotenetvisorkey><invoicenetvisorkey>5</invoicenetvisorkey></matchcreditnote></root>',
    );
  });

  it('credit notes are refused when the same credit exists that day', async () => {
    const original = ok(
      '<SalesInvoice><SalesInvoiceNetvisorKey>5</SalesInvoiceNetvisorKey><InvoiceStatus status="open">Open</InvoiceStatus><InvoicingCustomerNetvisorKey>42</InvoicingCustomerNetvisorKey></SalesInvoice>',
    );
    const { gw, fetchImpl } = gateway({
      'GET getsalesinvoice.nv': { xml: original },
      'GET salesinvoicelist.nv': { xml: ok(`<SalesInvoiceList>${salesRow(6, 42, 'Alfa Oy', '2026-03-03', '-25,10')}</SalesInvoiceList>`) },
    });
    const result = await gw.callTool('create_credit_note', {
      creditedInvoiceNetvisorKey: 5,
      date: '2026-03-03',
      lines: [{ productCode: 'P-1', quantity: '2', unitPrice: '10.00', vatPercent: '25.5' }],
    });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/possible_duplicate.*Netvisor key 6/);
    expect(calledUrls(fetchImpl).some(u => u.startsWith('POST'))).toBe(false);
  });

  it('a credit note that is created but not matched comes back with its key', async () => {
    const original = ok(
      '<SalesInvoice><SalesInvoiceNetvisorKey>5</SalesInvoiceNetvisorKey><InvoiceStatus status="open">Open</InvoiceStatus><InvoicingCustomerNetvisorKey>42</InvoicingCustomerNetvisorKey></SalesInvoice>',
    );
    const { gw } = gateway({
      'GET getsalesinvoice.nv': { xml: original },
      'GET salesinvoicelist.nv': { xml: ok('<SalesInvoiceList/>') },
      'POST salesinvoice.nv': { xml: ok('<Replies><InsertedDataIdentifier>6</InsertedDataIdentifier></Replies>') },
      'POST matchcreditnote.nv': { status: 400, xml: failed('INVALID_DATA :: Data form incorrect:. something') },
    });
    const result = await gw.callTool('create_credit_note', {
      creditedInvoiceNetvisorKey: 5,
      date: '2026-03-03',
      lines: [{ productCode: 'P-1', quantity: '1', unitPrice: '10.00', vatPercent: '25.5' }],
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ created: true, netvisorKey: '6', matchedToInvoice: false });
    expect(String((result.structuredContent as Record<string, unknown>).next)).toMatch(/netvisor_match_credit_note; do not create it again/);
  });
});

describe('bank details', () => {
  it('are never sent for a vendor or a customer', async () => {
    const { gw, fetchImpl } = gateway({
      'GET getvendor.nv': { xml: ok('<Vendors/>') },
      'POST vendor.nv': { xml: ok('<Replies><InsertedDataIdentifier>3</InsertedDataIdentifier></Replies>') },
      'GET getcustomer.nv': { xml: ok('<Customer><CustomerBaseInformation><Name>Alfa Oy</Name></CustomerBaseInformation></Customer>') },
      'POST customer.nv': { xml: ok() },
    });
    const created = await gw.callTool('create_vendor', {
      name: 'Toimittaja Oy',
      businessId: '7654321-0',
      address: 'Esimerkkikatu 1',
      postCode: '00100',
      city: 'Helsinki',
      country: 'FI',
      email: 'laskut@toimittaja.example',
    });
    expect(created.isError).toBeUndefined();
    await gw.callTool('update_vendor', { netvisorKey: 3, comment: 'Uusi yhteyshenkilö' });
    await gw.callTool('update_customer', { netvisorKey: 4, comment: '' });
    const bodies = [postedBody(fetchImpl, 'vendor.nv', 0), postedBody(fetchImpl, 'vendor.nv', 1), postedBody(fetchImpl, 'customer.nv')];
    for (const body of bodies) {
      expect(body).toMatch(/^<root>/);
      expect(body).not.toMatch(/bank|iban|bban|bic|directdebit/i);
    }
    // A field given as "" is emptied; the customer's current name goes with the edit.
    expect(bodies[2]).toBe(
      '<root><customer><customerbaseinformation><name>Alfa Oy</name></customerbaseinformation><customeradditionalinformation><comment></comment></customeradditionalinformation></customer></root>',
    );
  });

  it('cannot be given as input', async () => {
    const { gw, fetchImpl } = gateway({});
    const result = await gw.callTool('create_vendor', { name: 'X Oy', iban: 'FI0000000000000000' });
    expect(result.isError).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('purchase invoice approval', () => {
  const detail = (status: string, accounted = 'False') =>
    ok(`<PurchaseInvoice><PurchaseInvoiceNetvisorKey>9</PurchaseInvoiceNetvisorKey><ApprovalStatus>${status}</ApprovalStatus><IsAccounted>${accounted}</IsAccounted></PurchaseInvoice>`);

  it('approves for payment with the invoice\'s current accounting flag', async () => {
    const { gw, fetchImpl } = gateway({ 'GET getpurchaseinvoice.nv': { xml: detail('approved', 'True') }, 'POST purchaseinvoicepostingdata.nv': { xml: ok() } });
    const result = await gw.callTool('approve_purchase_invoice', { netvisorKey: 9 });
    expect(result.structuredContent).toMatchObject({ changed: true, statusBefore: 'approved', status: 'accepted' });
    expect(postedBody(fetchImpl, 'purchaseinvoicepostingdata.nv')).toBe(
      '<root><purchaseinvoicepostingdata><purchaseinvoicenetvisorkey>9</purchaseinvoicenetvisorkey><status>accepted</status><isreadyforaccounting>1</isreadyforaccounting></purchaseinvoicepostingdata></root>',
    );
  });

  it('does not review an invoice that is already approved for payment', async () => {
    const { gw, fetchImpl } = gateway({ 'GET getpurchaseinvoice.nv': { xml: detail('accepted') } });
    const result = await gw.callTool('review_purchase_invoice', { netvisorKey: 9, decision: 'reject' });
    expect(result.isError).toBe(true);
    expect(texts(result)[0]).toMatch(/already_approved/);
    expect(calledUrls(fetchImpl).some(u => u.startsWith('POST'))).toBe(false);
  });
});

describe('check_connection', () => {
  it('says the keys are wrong', async () => {
    const { gw } = gateway({
      'GET customerlist.nv': { status: 401, xml: failed('AUTHENTICATION_FAILED :: Integration keys are not valid. Please check the keys specific to the user and partner.') },
    });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'keys_invalid' });
  });

  it('says which resources the company has not allowed', async () => {
    const denied = { status: 403, xml: failed('SERVICE_ACCESS_ERROR :: Service error. The company has restricted access to the interface resource: x') };
    const { gw } = gateway({
      'GET customerlist.nv': { xml: ok('<Customerlist/>') },
      'GET salesinvoicelist.nv': denied,
      'GET purchaseinvoicelist.nv': { xml: ok('<PurchaseInvoiceList/>') },
      'GET accountingledger.nv': { xml: ok('<Vouchers/>') },
      'GET accountingperiodlist.nv': { xml: ok('<AccountingPeriodList/>') },
    });
    const result = await gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: true, reason: null, missingResources: ['salesinvoicelist.nv'] });
  });

  it('says the company is not allowed at all', async () => {
    const denied = { status: 403, xml: failed('SERVICE_ACCESS_ERROR :: Service error. The company has restricted access to the interface resource: x') };
    const routes = Object.fromEntries(
      ['customerlist.nv', 'salesinvoicelist.nv', 'purchaseinvoicelist.nv', 'accountingledger.nv', 'accountingperiodlist.nv'].map(r => [`GET ${r}`, denied]),
    );
    const result = await gateway(routes).gw.callTool('check_connection', {});
    expect(result.structuredContent).toMatchObject({ connected: false, reason: 'resource_not_allowed' });
  });
});

describe('long lists', () => {
  it('split key lists by count and by address length', async () => {
    const { keyChunks } = await import('../src/netvisor/purchases.js');
    const keys = Array.from({ length: 1200 }, (_, i) => String(1_000_000 + i));
    const chunks = keyChunks(keys);
    expect(chunks.flat()).toEqual(keys);
    for (const chunk of chunks) expect(chunk.join(',').length).toBeLessThanOrEqual(1500);
    expect(keyChunks(['1', '2', '3'], 2)).toEqual([['1', '2'], ['3']]);
  });

  it('are cut off with a mark, never silently', async () => {
    const many = Array.from({ length: 600 }, (_, i) => `<Customer><Netvisorkey>${i + 1}</Netvisorkey><Name>Asiakas ${i + 1}</Name></Customer>`).join('');
    const { gw } = gateway({ 'GET customerlist.nv': { xml: ok(`<Customerlist>${many}</Customerlist>`) } });
    const data = (await gw.callTool('list_customers', {})).structuredContent as Record<string, any>;
    expect(data.customers).toHaveLength(500);
    expect(data.truncated).toBe(true);
    expect(data.truncatedNote).toMatch(/more than 500/);
    const few = gateway({ 'GET customerlist.nv': { xml: ok('<Customerlist><Customer><Netvisorkey>1</Netvisorkey></Customer></Customerlist>') } });
    const small = (await few.gw.callTool('list_customers', {})).structuredContent as Record<string, any>;
    expect(small.truncated).toBe(false);
    expect(small.truncatedNote).toBeUndefined();
  });
});

describe('invoice_sales_orders', () => {
  it('sends each customer once, by the customer\'s key, with every line and its delivery date', async () => {
    const order = (key: number, customer: number, lineKey: number) =>
      ok(
        `<SalesInvoice><SalesInvoiceNetvisorKey>${key}</SalesInvoiceNetvisorKey><InvoiceStatus status="undelivered">Undelivered</InvoiceStatus>` +
          `<InvoicingCustomerNetvisorKey>${customer}</InvoicingCustomerNetvisorKey><InvoiceLines><InvoiceLine><SalesInvoiceProductLine>` +
          `<NetvisorKey>${lineKey}</NetvisorKey><SalesInvoiceProductLineQuantity>2</SalesInvoiceProductLineQuantity></SalesInvoiceProductLine></InvoiceLine></InvoiceLines></SalesInvoice>`,
      );
    const { gw, fetchImpl } = gateway({
      'GET getorder.nv': url => ({ xml: url.searchParams.get('netvisorkey') === '7' ? order(7, 42, 70) : order(8, 42, 80) }),
      'POST salesorderinvoicing.nv': {
        xml: ok('<Replies><Reply><DeliveredSalesOrderProductLineCount>2</DeliveredSalesOrderProductLineCount><SalesInvoices><SalesInvoiceID>900</SalesInvoiceID></SalesInvoices></Reply></Replies>'),
      },
    });
    const result = await gw.callTool('invoice_sales_orders', { orderNetvisorKeys: [7, 8], invoiceDate: '2026-03-02' });
    expect(result.structuredContent).toMatchObject({ done: true, orders: 2, invoiceNetvisorKeys: ['900'] });
    const line = (key: number) =>
      `<invoicingproductline><netvisorkey>${key}</netvisorkey><deliverydate format="ansi">2026-03-02</deliverydate><deliveryamount ispostdelivery="false">2</deliveryamount></invoicingproductline>`;
    expect(postedBody(fetchImpl, 'salesorderinvoicing.nv')).toBe(
      `<root><salesorderinvoicing><invoicingcustomer><netvisorkey>42</netvisorkey><invoicedate format="ansi">2026-03-02</invoicedate><invoicingproductlines>${line(70)}${line(80)}</invoicingproductlines></invoicingcustomer></salesorderinvoicing></root>`,
    );
  });
});
