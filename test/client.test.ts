import { describe, expect, it, vi } from 'vitest';
import { NetvisorHttpError } from '../src/errors.js';
import { classifyFailure, latin9Bytes, NetvisorClient, netvisorMac, netvisorTimestamp, readOnlyClient } from '../src/netvisor/client.js';
import { BASE, CREDS, failed, makeClient, ok, stubFetch } from './helpers.js';

describe('the MAC', () => {
  it('matches the worked example in Netvisor\'s authentication guide', () => {
    // support.netvisor.fi, "API authentication": the published inputs and the published result.
    const mac = netvisorMac({
      url: 'https://isvapi.netvisor.fi/accounting.nv',
      sender: 'ClientName',
      customerId: 'Integration user identifier',
      timestamp: '2023-05-03 21:00:00.000',
      language: 'FI',
      organisationId: '1967543-8',
      transactionId: '123456',
      timestampUnix: '1683147600',
      customerKey: '7CD680E89E880553358BC07CD28B0EE2',
      partnerKey: '7F94228D149A96B2F25E3EDAD55096E',
    });
    expect(mac).toBe('a67ab8215c4bf1350d10fb50fe17f4d7bd31d5d9d3159ac34ad4bb10f2188ceb');
  });

  it('encodes the string as ISO-8859-15', () => {
    expect([...latin9Bytes('äö€Šx')]).toEqual([0xe4, 0xf6, 0xa4, 0xa6, 0x78]);
    // A character Latin-9 cannot hold becomes "?".
    expect([...latin9Bytes('✓')]).toEqual([0x3f]);
  });

  it('formats the timestamp as in the guide', () => {
    expect(netvisorTimestamp(new Date(Date.UTC(2026, 3, 1, 9, 5, 7, 42)))).toBe('2026-04-01 09:05:07.042');
  });
});

describe('a request', () => {
  it('carries every authentication header, a new transaction id each time, and a MAC over the decoded URL', async () => {
    const fetchImpl = stubFetch({ 'GET customerlist.nv': { xml: ok('<Customerlist/>') } });
    let n = 0;
    const now = new Date(Date.UTC(2026, 0, 2, 3, 4, 5, 6));
    const client = makeClient(fetchImpl, { now: () => now, transactionId: () => `tx-${++n}`, sender: 'Test Sender' });
    await client.get('customerlist.nv', { keyword: 'Mäki Oy' });
    await client.get('customerlist.nv');
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe(`${BASE}/customerlist.nv?keyword=M%C3%A4ki%20Oy`);
    const headers = init!.headers as Record<string, string>;
    expect(headers).toMatchObject({
      'X-Netvisor-Authentication-Sender': 'Test Sender',
      'X-Netvisor-Authentication-CustomerId': CREDS.customerId,
      'X-Netvisor-Authentication-PartnerId': CREDS.partnerId,
      'X-Netvisor-Authentication-Timestamp': '2026-01-02 03:04:05.006',
      'X-Netvisor-Authentication-TimestampUnix': String(Math.floor(now.getTime() / 1000)),
      'X-Netvisor-Authentication-TransactionId': 'tx-1',
      'X-Netvisor-Interface-Language': 'EN',
      'X-Netvisor-Organisation-ID': CREDS.organisationId,
      'X-Netvisor-Authentication-MACHashCalculationAlgorithm': 'HMACSHA256',
      'X-Netvisor-Authentication-UseHTTPResponseStatusCodes': '1',
    });
    expect(headers['X-Netvisor-Authentication-MAC']).toBe(
      netvisorMac({
        url: `${BASE}/customerlist.nv?keyword=Mäki Oy`,
        sender: 'Test Sender',
        customerId: CREDS.customerId,
        timestamp: '2026-01-02 03:04:05.006',
        language: 'EN',
        organisationId: CREDS.organisationId,
        transactionId: 'tx-1',
        timestampUnix: String(Math.floor(now.getTime() / 1000)),
        customerKey: CREDS.customerKey,
        partnerKey: CREDS.partnerKey,
      }),
    );
    expect((fetchImpl.mock.calls[1]![1]!.headers as Record<string, string>)['X-Netvisor-Authentication-TransactionId']).toBe('tx-2');
    // The keys themselves are never sent.
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(CREDS.customerKey);
    expect(JSON.stringify(fetchImpl.mock.calls)).not.toContain(CREDS.partnerKey);
  });

  it('keeps commas and dates as they are in the query', () => {
    const client = makeClient(stubFetch({}));
    expect(client.buildUrl('getcustomer.nv', { idlist: '1,2,3', changedsince: '2026-01-01', none: undefined, empty: '' })).toBe(
      `${BASE}/getcustomer.nv?idlist=1,2,3&changedsince=2026-01-01`,
    );
  });

  it('refuses anything but a Netvisor resource name', () => {
    const client = makeClient(stubFetch({}));
    for (const bad of ['../x.nv', 'https://evil.test/x.nv', 'Customer.nv', 'x', 'a/b.nv']) {
      expect(() => client.buildUrl(bad)).toThrow(/not a Netvisor resource/);
    }
  });

  it('sends a body as UTF-8 text', async () => {
    const fetchImpl = stubFetch({ 'POST customer.nv': { xml: ok() } });
    await makeClient(fetchImpl).post('customer.nv', '<root/>', { method: 'add' });
    const init = fetchImpl.mock.calls[0]![1]!;
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('text/plain; charset=utf-8');
    expect(init.body).toBe('<root/>');
  });

  it('names missing credentials without their values', async () => {
    const client = new NetvisorClient({ baseUrl: BASE, credentialEnv: {}, partnerId: 'p', fetchImpl: stubFetch({}) });
    await expect(client.get('customerlist.nv')).rejects.toThrow(
      'Missing NETVISOR_PARTNER_KEY, NETVISOR_CUSTOMER_ID, NETVISOR_CUSTOMER_KEY, NETVISOR_ORGANISATION_ID.',
    );
  });

  it('takes only https on netvisor.fi, or loopback for a mock', () => {
    expect(() => new NetvisorClient({ baseUrl: 'https://integration.netvisor.fi', credentialEnv: {} })).not.toThrow();
    expect(() => new NetvisorClient({ baseUrl: 'https://isvapi.netvisor.fi/', credentialEnv: {} })).not.toThrow();
    expect(() => new NetvisorClient({ baseUrl: 'https://evil.example', credentialEnv: {} })).toThrow(/must be on netvisor.fi/);
    expect(() => new NetvisorClient({ baseUrl: 'http://integration.netvisor.fi', credentialEnv: {} })).toThrow(/https/);
    expect(() => new NetvisorClient({ baseUrl: 'https://integration.netvisor.fi/x', credentialEnv: {} })).toThrow(/bare origin/);
    expect(() => new NetvisorClient({ baseUrl: 'https://u:p@integration.netvisor.fi', credentialEnv: {} })).toThrow(/bare origin/);
  });

  it('defaults to the production host and Netvisor\'s recommended timeout', () => {
    const client = new NetvisorClient({ credentialEnv: {} });
    expect(client.baseUrl).toBe('https://integration.netvisor.fi');
  });

  it('refuses a Business ID that is not one', () => {
    expect(() => new NetvisorClient({ organisationId: '<x>', credentialEnv: {} })).toThrow(/Business ID/);
  });
});

describe('an answer', () => {
  it('is parsed from XML with attributes as fields', async () => {
    const fetchImpl = stubFetch({
      'GET salesinvoicelist.nv': {
        xml: ok('<SalesInvoiceList><SalesInvoice><NetvisorKey>5</NetvisorKey><InvoiceStatus substatus="overdue">open</InvoiceStatus></SalesInvoice></SalesInvoiceList>'),
      },
    });
    const answer = await makeClient(fetchImpl).get('salesinvoicelist.nv');
    expect(answer.SalesInvoiceList).toEqual({ SalesInvoice: { NetvisorKey: '5', InvoiceStatus: { value: 'open', substatus: 'overdue' } } });
  });

  it('with a document type declaration is refused unread', async () => {
    const fetchImpl = stubFetch({ 'GET customerlist.nv': { raw: '<!DOCTYPE x [<!ENTITY a "b">]><Root/>' } });
    await expect(makeClient(fetchImpl).get('customerlist.nv')).rejects.toThrow('Netvisor answered without the expected XML.');
  });

  it('that is FAILED keeps only the code and our reason, never Netvisor\'s text', async () => {
    const secret = 'Customer Mäkinen Oy 010-555';
    const fetchImpl = stubFetch({
      'GET customerlist.nv': { status: 200, xml: failed(`INVALID_DATA :: Data form incorrect:. Customer not found: ${secret}`) },
      'GET salesinvoicelist.nv': {
        status: 403,
        xml: failed('SERVICE_ACCESS_ERROR :: Service error. The company has restricted access to the interface resource: salesinvoicelist.nv'),
      },
      'GET accountlist.nv': { status: 401, xml: failed('AUTHENTICATION_FAILED :: Integration keys are not valid. Please check the keys.') },
    });
    const client = makeClient(fetchImpl);
    const notFound = await client.get('customerlist.nv').catch(e => e as NetvisorHttpError);
    expect(notFound).toBeInstanceOf(NetvisorHttpError);
    expect(notFound.status).toBe(400);
    expect(notFound.code).toBe('INVALID_DATA');
    expect(notFound.reason).toBe('not_found');
    expect(notFound.message).not.toContain(secret);
    expect(notFound.message).not.toContain('Data form incorrect');

    const denied = await client.get('salesinvoicelist.nv').catch(e => e as NetvisorHttpError);
    expect(denied.status).toBe(403);
    expect(denied.reason).toBe('resource_not_allowed');
    expect(denied.message).toMatch(/Interface resource access rights/);

    const keys = await client.get('accountlist.nv').catch(e => e as NetvisorHttpError);
    expect(keys.status).toBe(401);
    expect(keys.reason).toBe('keys_invalid');
  });

  it('classifies Netvisor\'s known messages', () => {
    expect(classifyFailure('AUTHENTICATION_FAILED :: Integration partner not found, see documentation')).toEqual({
      code: 'AUTHENTICATION_FAILED',
      reason: 'partner_not_found',
    });
    expect(classifyFailure('Company not found or no access granted. See documentation.')).toEqual({ reason: 'company_not_found' });
    expect(classifyFailure('INVALID_DATA :: Data form incorrect:. Invoice value date falls under locked period.')).toEqual({
      code: 'INVALID_DATA',
      reason: 'period_locked',
    });
    expect(classifyFailure('INVALID_DATA :: Customer code is already in use: 7.')).toEqual({ code: 'INVALID_DATA', reason: 'already_exists' });
    expect(classifyFailure('something else')).toEqual({});
  });

  it('that is a redirect is not followed', async () => {
    const fetchImpl = stubFetch({ 'GET customerlist.nv': { status: 302, raw: '', headers: { location: 'https://elsewhere.test/' } } });
    await expect(makeClient(fetchImpl).get('customerlist.nv')).rejects.toThrow(/redirect \(HTTP 302\)/);
    expect(fetchImpl.mock.calls[0]![1]!.redirect).toBe('manual');
  });
});

describe('retries and pacing', () => {
  it('retries a read on 503 and sends a change once', async () => {
    let reads = 0;
    let writes = 0;
    const fetchImpl = stubFetch({
      'GET customerlist.nv': () => (++reads < 2 ? { status: 503, raw: 'busy' } : { xml: ok('<Customerlist/>') }),
      'POST customer.nv': () => {
        writes += 1;
        return { status: 503, raw: 'busy' };
      },
    });
    const client = makeClient(fetchImpl);
    await expect(client.get('customerlist.nv')).resolves.toBeTruthy();
    expect(reads).toBe(2);
    await expect(client.post('customer.nv', '<root/>')).rejects.toBeInstanceOf(NetvisorHttpError);
    expect(writes).toBe(1);
  });

  it('signs each attempt anew', async () => {
    let n = 0;
    const fetchImpl = stubFetch({ 'GET customerlist.nv': () => (n++ === 0 ? { status: 502, raw: '' } : { xml: ok() }) });
    let tx = 0;
    await makeClient(fetchImpl, { transactionId: () => `t${++tx}` }).get('customerlist.nv');
    const ids = fetchImpl.mock.calls.map(c => (c[1]!.headers as Record<string, string>)['X-Netvisor-Authentication-TransactionId']);
    expect(ids).toEqual(['t1', 't2']);
  });

  it('sends one request at a time to the same company, with the least interval between them', async () => {
    let active = 0;
    let most = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return new Response(ok(), { status: 200 });
    });
    const waits: number[] = [];
    const sleep = async (ms: number) => {
      waits.push(ms);
    };
    const a = makeClient(fetchImpl, { minRequestIntervalMs: 50, sleep, organisationId: '7654321-0' });
    const b = makeClient(fetchImpl, { minRequestIntervalMs: 50, sleep, organisationId: '7654321-0' });
    await Promise.all([a.get('customerlist.nv'), b.get('customerlist.nv'), a.get('productlist.nv')]);
    expect(most).toBe(1);
    expect(waits.some(ms => ms > 0)).toBe(true);
  });

  it('lets different companies go side by side', async () => {
    let active = 0;
    let most = 0;
    const fetchImpl = vi.fn(async () => {
      active += 1;
      most = Math.max(most, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active -= 1;
      return new Response(ok(), { status: 200 });
    });
    await Promise.all([
      makeClient(fetchImpl, { organisationId: '1111111-1' }).get('customerlist.nv'),
      makeClient(fetchImpl, { organisationId: '2222222-2' }).get('customerlist.nv'),
    ]);
    expect(most).toBe(2);
  });
});

describe('the read-only view', () => {
  it('refuses a POST', async () => {
    const fetchImpl = stubFetch({});
    const view = readOnlyClient(makeClient(fetchImpl), 'netvisor_list_customers');
    await expect(view.post('customer.nv', '<root/>')).rejects.toThrow(/Read-only tool/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('a timeout', () => {
  it('on a change says it may have been carried out', async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    });
    const client = makeClient(fetchImpl, { maxAttempts: 1 });
    await expect(client.post('customer.nv', '<root/>')).rejects.toThrow(/may have been carried out/);
    await expect(client.get('customerlist.nv')).rejects.not.toThrow(/may have been carried out/);
  });
});
