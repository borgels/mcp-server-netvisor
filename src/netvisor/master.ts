import { z } from 'zod/v4';
import type { UpstreamClient } from './client.js';
import {
  allowDuplicate,
  countryCode,
  dimensionInput,
  dimensionNodes,
  insertedKey,
  netvisorKey,
  positiveAmount,
  RefusedBeforeSending,
  shortText,
  vatPercent,
  limitRows,
  withoutStatus,
} from './common.js';
import { asArray, el, field, group, textField, xmlDocument, type XmlNode } from './xml.js';

/** Customers, vendors, products and dimensions: Netvisor's master data. */

// ---------------------------------------------------------------------------------------------------------------
// Customers

export const listCustomersShape = {
  keyword: shortText(100).optional().describe('Search by name, customer code or Business ID.'),
  email: shortText(200).optional().describe('Search by e-mail address.'),
  changedSince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Only customers changed on or after this date (YYYY-MM-DD).'),
};

export async function listCustomers(client: UpstreamClient, input: { keyword?: string; email?: string; changedSince?: string }) {
  const answer = await client.get('customerlist.nv', {
    keyword: input.keyword,
    emailkeyword: input.email,
    changedsince: input.changedSince,
  });
  const customers = asArray(field(field(answer, 'Customerlist'), 'Customer')).map(c => ({
    netvisorKey: textField(c, 'Netvisorkey'),
    name: textField(c, 'Name'),
    code: textField(c, 'Code'),
    businessId: textField(c, 'OrganisationIdentifier'),
    group: textField(c, 'CustomerGroupName'),
  }));
  const { rows, ...limit } = limitRows(customers, 'Narrow it with keyword, email or changedSince.');
  return { customers: rows, count: rows.length, ...limit };
}

export const getCustomersShape = {
  netvisorKeys: z.array(netvisorKey).min(1).max(100).describe('Netvisor keys of the customers (from netvisor_list_customers).'),
};

export async function getCustomers(client: UpstreamClient, input: { netvisorKeys: number[] }) {
  const keys = [...new Set(input.netvisorKeys)];
  const answer = await client.get('getcustomer.nv', keys.length === 1 ? { id: keys[0] } : { idlist: keys.join(',') });
  return withoutStatus(answer);
}

const customerFields = {
  name: shortText(250).describe('Name of the customer.'),
  code: shortText(50).optional().describe('Customer code. Left out: Netvisor gives the next free code.'),
  businessId: shortText(50).optional().describe('Business ID (Y-tunnus) or other organisation id of the customer.'),
  streetAddress: shortText(100).optional(),
  postCode: shortText(20).optional(),
  city: shortText(50).optional(),
  country: countryCode.optional(),
  phone: shortText(50).optional(),
  email: z.email().max(200).optional().describe('E-mail address for the customer.'),
  emailInvoicingAddress: z.email().max(200).optional().describe('Address e-mail invoices go to.'),
  isPrivateCustomer: z.boolean().optional().describe('A consumer rather than a company.'),
  isActive: z.boolean().optional(),
  contactPerson: shortText(100).optional(),
  contactPersonEmail: z.email().max(200).optional(),
  contactPersonPhone: shortText(50).optional(),
  comment: shortText(500).optional().describe('Internal comment on the customer card.'),
  yourDefaultReference: shortText(100).optional().describe('Default "your reference" on invoices to the customer.'),
};

export const createCustomerShape = { ...customerFields, allowDuplicate };
/** For an update: every field optional, and a text field may be "" to empty it in Netvisor (the name excepted). */
function updateFields<T extends Record<string, z.ZodType>>(fields: T, required: readonly string[] = ['name']) {
  return Object.fromEntries(
    Object.entries(fields).map(([k, v]) => {
      const inner = v instanceof z.ZodOptional ? (v.unwrap() as z.ZodType) : v;
      const clearable = inner instanceof z.ZodString && !required.includes(k);
      return [k, (clearable ? z.union([inner, z.literal('')]).describe(`${inner.description ?? ''} "" empties it.`.trim()) : inner).optional()];
    }),
  ) as { [K in keyof T]: z.ZodOptional<z.ZodType> };
}

export const updateCustomerShape = { netvisorKey, ...updateFields(customerFields) };

type CustomerInput = {
  name?: string;
  code?: string;
  businessId?: string;
  streetAddress?: string;
  postCode?: string;
  city?: string;
  country?: string;
  phone?: string;
  email?: string;
  emailInvoicingAddress?: string;
  isPrivateCustomer?: boolean;
  isActive?: boolean;
  contactPerson?: string;
  contactPersonEmail?: string;
  contactPersonPhone?: string;
  comment?: string;
  yourDefaultReference?: string;
};

const flag = (v: boolean | undefined) => (v === undefined ? undefined : v ? 1 : 0);

/**
 * customer.dtd, in its order. Bank details (directdebitbankaccount) are never sent: changing bank details is not
 * something this server does.
 */
function customerXml(input: CustomerInput, isNew: boolean): string {
  return xmlDocument(
    group('customer', [
      group(
        'customerbaseinformation',
        [
          input.code !== undefined
            ? el('internalidentifier', input.code)
            : isNew
              ? el('internalidentifier', '', { type: 'automatic' })
              : undefined,
          el('externalidentifier', input.businessId),
          el('name', input.name),
          el('streetaddress', input.streetAddress),
          el('city', input.city),
          el('postnumber', input.postCode),
          el('country', input.country, { type: 'ISO-3166' }),
          el('phonenumber', input.phone),
          el('email', input.email),
          el('isactive', flag(input.isActive) ?? (isNew ? 1 : undefined)),
          el('isprivatecustomer', flag(input.isPrivateCustomer)),
          el('emailinvoicingaddress', input.emailInvoicingAddress),
        ],
        { keepEmpty: true },
      ),
      group('customercontactdetails', [
        el('contactperson', input.contactPerson),
        el('contactpersonemail', input.contactPersonEmail),
        el('contactpersonphone', input.contactPersonPhone),
      ]),
      group('customeradditionalinformation', [el('comment', input.comment), el('yourdefaultreference', input.yourDefaultReference)]),
    ]),
  );
}

export async function createCustomer(client: UpstreamClient, input: CustomerInput & { name: string; allowDuplicate?: boolean }) {
  if (!input.allowDuplicate) {
    // Netvisor has no idempotency key: a customer with the same Business ID, code or name is looked for first, so a
    // repeated call does not make a second card.
    const probes = [input.businessId, input.code, input.name].filter((v): v is string => Boolean(v));
    for (const keyword of probes) {
      const found = await listCustomers(client, { keyword });
      const same = found.customers.find(
        c =>
          (input.businessId && c.businessId === input.businessId) ||
          (input.code && c.code === input.code) ||
          c.name?.toLowerCase() === input.name.toLowerCase(),
      );
      if (same) {
        throw new RefusedBeforeSending(
          'possible_duplicate',
          `a customer with the same Business ID, code or name already exists (Netvisor key ${same.netvisorKey}). Use it, or repeat with allowDuplicate after the user has asked for another.`,
        );
      }
    }
  }
  const answer = await client.post('customer.nv', customerXml(input, true), { method: 'add' });
  return { created: true, netvisorKey: insertedKey(answer) };
}

export async function updateCustomer(client: UpstreamClient, input: CustomerInput & { netvisorKey: number }) {
  const { netvisorKey: id, ...rest } = input;
  if (Object.values(rest).every(v => v === undefined)) {
    throw new RefusedBeforeSending('nothing_to_change', 'give at least one field to change.');
  }
  // Netvisor's edit wants the customer's base information with the name; fields left out stay as they are (tried
  // against Netvisor's test environment). The current name is read when the caller does not change it.
  const name = rest.name ?? textField(field(field(await client.get('getcustomer.nv', { id }), 'Customer'), 'CustomerBaseInformation'), 'Name');
  if (!name) {
    throw new RefusedBeforeSending('not_found', `no customer with Netvisor key ${id}.`);
  }
  await client.post('customer.nv', customerXml({ ...rest, name }, false), { method: 'edit', id });
  return { updated: true, netvisorKey: String(id) };
}

// ---------------------------------------------------------------------------------------------------------------
// Vendors

export const listVendorsShape = {
  changedSince: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional()
    .describe('Only vendors changed on or after this date (YYYY-MM-DD). Left out: all vendors.'),
  page: z.number().int().min(1).max(1000).optional().describe('Page, 500 vendors per page. Default 1.'),
};

/** Netvisor has no vendor list resource; getvendor.nv with changedSince and a page is the list (500 per page). */
export async function listVendors(client: UpstreamClient, input: { changedSince?: string; page?: number }) {
  const answer = await client.get('getvendor.nv', { changedSince: input.changedSince ?? '2000-01-01', page: input.page ?? 1 });
  const vendors = [...asArray(field(field(answer, 'Vendors'), 'Vendor')), ...asArray(field(answer, 'Vendor'))].map(v => {
    const base = field(v, 'VendorBaseInformation');
    return {
      netvisorKey: textField(v, 'NetvisorKey'),
      code: textField(base, 'Code'),
      name: textField(base, 'Name'),
      businessId: textField(base, 'OrganizationId'),
      city: textField(base, 'City'),
      group: textField(base, 'GroupName'),
    };
  });
  return { vendors, count: vendors.length, page: input.page ?? 1, morePagesPossible: vendors.length >= 500 };
}

export const getVendorsShape = {
  netvisorKeys: z.array(netvisorKey).min(1).max(100).describe('Netvisor keys of the vendors.'),
};

export async function getVendors(client: UpstreamClient, input: { netvisorKeys: number[] }) {
  const keys = [...new Set(input.netvisorKeys)];
  const answer = await client.get('getvendor.nv', keys.length === 1 ? { NetvisorKey: keys[0] } : { NetvisorKeyList: keys.join(',') });
  return withoutStatus(answer);
}

const vendorFields = {
  name: shortText(250).describe('Name of the vendor.'),
  code: shortText(50).optional().describe('Vendor code.'),
  businessId: shortText(50).optional().describe('Business ID (Y-tunnus) or other organisation id.'),
  address: shortText(80).optional(),
  postCode: shortText(50).optional(),
  city: shortText(50).optional(),
  country: countryCode.optional(),
  group: shortText(255).optional().describe('Vendor group name.'),
  phone: shortText(50).optional(),
  email: z.email().max(200).optional(),
  contactPersonName: shortText(100).optional(),
  contactPersonPhone: shortText(50).optional(),
  contactPersonEmail: z.email().max(200).optional(),
  homepage: shortText(200).optional(),
  comment: shortText(500).optional(),
};

/** Netvisor refuses a new vendor without its address, country and Business ID (tried in its test environment). */
export const createVendorShape = {
  ...vendorFields,
  businessId: shortText(50).describe('Business ID (Y-tunnus) or other organisation id.'),
  address: shortText(80).describe('Street address.'),
  postCode: shortText(50),
  city: shortText(50),
  country: countryCode.describe('Two-letter country code, e.g. FI.'),
  allowDuplicate,
};
export const updateVendorShape = { netvisorKey, ...updateFields(vendorFields) };

type VendorInput = Partial<Record<keyof typeof vendorFields, string>>;

/**
 * vendor.xsd, in its order. The vendor's bank accounts (vendorbankaccounts) are never sent, so no tool can add or
 * change where money goes. An edit without them leaves the vendor's bank accounts as they are: tried in Netvisor's
 * test environment with a vendor that had one (changing the comment, the address and the name, and emptying a field).
 */
function vendorXml(input: VendorInput): string {
  return xmlDocument(
    group('vendor', [
      group('vendorbaseinformation', [
        el('code', input.code),
        el('name', input.name),
        el('address', input.address),
        el('postcode', input.postCode),
        el('city', input.city),
        el('country', input.country, { type: 'ISO-3166' }),
        el('organizationid', input.businessId),
        el('groupname', input.group),
      ]),
      group('vendorcontactdetails', [
        el('phonenumber', input.phone),
        el('email', input.email),
        el('contactpersonname', input.contactPersonName),
        el('contactpersonphonenumber', input.contactPersonPhone),
        el('contactpersonemail', input.contactPersonEmail),
        el('homepage', input.homepage),
        el('comment', input.comment),
      ]),
    ]),
  );
}

export async function createVendor(client: UpstreamClient, input: VendorInput & { name: string; allowDuplicate?: boolean }) {
  if (!input.allowDuplicate) {
    const all = await listVendors(client, {});
    const same = all.vendors.find(
      v =>
        (input.businessId && v.businessId === input.businessId) ||
        (input.code && v.code === input.code) ||
        v.name?.toLowerCase() === input.name.toLowerCase(),
    );
    if (same) {
      throw new RefusedBeforeSending(
        'possible_duplicate',
        `a vendor with the same Business ID, code or name already exists (Netvisor key ${same.netvisorKey}). Use it, or repeat with allowDuplicate after the user has asked for another.`,
      );
    }
  }
  const { allowDuplicate: _ignored, ...fields } = input;
  const answer = await client.post('vendor.nv', vendorXml(fields), { method: 'add' });
  return { created: true, netvisorKey: insertedKey(answer) };
}

export async function updateVendor(client: UpstreamClient, input: VendorInput & { netvisorKey: number }) {
  const { netvisorKey: id, ...rest } = input;
  if (Object.values(rest).every(v => v === undefined)) {
    throw new RefusedBeforeSending('nothing_to_change', 'give at least one field to change.');
  }
  await client.post('vendor.nv', vendorXml(rest), { method: 'edit', netvisorkey: id });
  return { updated: true, netvisorKey: String(id) };
}

// ---------------------------------------------------------------------------------------------------------------
// Products

export const listProductsShape = {
  keyword: shortText(100).optional().describe('Search by product code or name.'),
};

export async function listProducts(client: UpstreamClient, input: { keyword?: string; includeInactive?: boolean }) {
  const answer = await client.get('productlist.nv', {
    keyword: input.keyword,
  });
  const products = asArray(field(field(answer, 'ProductList'), 'Product')).map(p => ({
    netvisorKey: textField(p, 'NetvisorKey'),
    code: textField(p, 'ProductCode'),
    name: textField(p, 'Name'),
    unitPrice: textField(p, 'UnitPrice'),
    unitGrossPrice: textField(p, 'UnitGrossPrice'),
  }));
  const { rows, ...limit } = limitRows(products, 'Narrow it with keyword.');
  return { products: rows, count: rows.length, ...limit };
}

export const getProductsShape = {
  netvisorKeys: z.array(netvisorKey).min(1).max(100).optional().describe('Netvisor keys of the products.'),
  codes: z.array(shortText(50)).min(1).max(20).optional().describe('Product codes (up to 20).'),
};

export function checkGetProducts(input: Record<string, unknown>): string | undefined {
  return (input.netvisorKeys === undefined) === (input.codes === undefined) ? 'Give netvisorKeys or codes, not both.' : undefined;
}

export async function getProducts(client: UpstreamClient, input: { netvisorKeys?: number[]; codes?: string[] }) {
  const query = input.netvisorKeys
    ? input.netvisorKeys.length === 1
      ? { id: input.netvisorKeys[0] }
      : { idlist: input.netvisorKeys.join(',') }
    : input.codes!.length === 1
      ? { code: input.codes![0] }
      : { codelist: input.codes!.join(',') };
  return withoutStatus(await client.get('getproduct.nv', query));
}

const productFields = {
  name: shortText(200).describe('Product name.'),
  code: shortText(50).optional().describe('Product code.'),
  group: shortText(100).describe('Product group name (must exist in Netvisor).'),
  description: shortText(1000).optional(),
  unitPrice: positiveAmount.optional().describe('Unit price, decimal string ("149.00").'),
  unitPriceType: z.enum(['net', 'gross']).optional().describe('Whether unitPrice is without (net, default) or with VAT.'),
  unit: shortText(20).optional().describe('Unit, such as kpl or h.'),
  purchasePrice: positiveAmount.optional(),
  isActive: z.boolean().optional(),
  isSalesProduct: z.boolean().optional(),
  defaultVatPercent: vatPercent.describe('Default VAT percent of the product.'),
  defaultDomesticAccountNumber: z.string().regex(/^\d{1,10}$/).optional().describe('Default sales account for domestic sales.'),
};

export const createProductShape = { ...productFields, allowDuplicate };
export const updateProductShape = { netvisorKey, ...updateFields(productFields, ['name', 'group', 'defaultVatPercent', 'unitPrice', 'purchasePrice', 'defaultDomesticAccountNumber']) };

type ProductInput = {
  name?: string;
  code?: string;
  group?: string;
  description?: string;
  unitPrice?: string;
  unitPriceType?: 'net' | 'gross';
  unit?: string;
  purchasePrice?: string;
  isActive?: boolean;
  isSalesProduct?: boolean;
  defaultVatPercent?: string;
  defaultDomesticAccountNumber?: string;
};

/** product.dtd, in its order. productgroup, name, isactive and issalesproduct are required by the DTD. */
function productXml(input: Required<Pick<ProductInput, 'name' | 'group'>> & ProductInput): string {
  return xmlDocument(
    group('product', [
      group('productbaseinformation', [
        el('productcode', input.code),
        el('productgroup', input.group),
        el('name', input.name),
        el('description', input.description),
        el('unitprice', input.unitPrice, { type: input.unitPriceType ?? 'net' }),
        el('unit', input.unit),
        el('purchaseprice', input.purchasePrice),
        el('isactive', flag(input.isActive) ?? 1),
        el('issalesproduct', flag(input.isSalesProduct) ?? 1),
      ]),
      input.defaultVatPercent !== undefined
        ? group('productbookkeepingdetails', [
            el('defaultvatpercentage', input.defaultVatPercent),
            el('defaultdomesticaccountnumber', input.defaultDomesticAccountNumber),
          ])
        : undefined,
    ]),
  );
}

export async function createProduct(
  client: UpstreamClient,
  input: ProductInput & { name: string; group: string; defaultVatPercent: string; allowDuplicate?: boolean },
) {
  if (!input.allowDuplicate) {
    const found = await listProducts(client, { keyword: input.code ?? input.name });
    const same = found.products.find(
      p => (input.code && p.code === input.code) || p.name?.toLowerCase() === input.name.toLowerCase(),
    );
    if (same) {
      throw new RefusedBeforeSending(
        'possible_duplicate',
        `a product with the same code or name already exists (Netvisor key ${same.netvisorKey}). Use it, or repeat with allowDuplicate after the user has asked for another.`,
      );
    }
  }
  const answer = await client.post('product.nv', productXml(input), { method: 'add', useonlyexistingdimensions: 1 });
  return { created: true, netvisorKey: insertedKey(answer) };
}

/**
 * product.dtd requires the group, name and flags in every message, so an edit reads the product first and sends its
 * current values for what the caller does not change.
 */
export async function updateProduct(client: UpstreamClient, input: ProductInput & { netvisorKey: number }) {
  const { netvisorKey: id, ...rest } = input;
  if (Object.values(rest).every(v => v === undefined)) {
    throw new RefusedBeforeSending('nothing_to_change', 'give at least one field to change.');
  }
  const current = field(await client.get('getproduct.nv', { id }), 'Product');
  const base = field(current, 'ProductBaseInformation');
  const name = rest.name ?? textField(base, 'Name');
  const groupName = rest.group ?? textField(base, 'ProductGroup');
  if (!name || !groupName) {
    throw new RefusedBeforeSending('not_found', 'the product, its name or its group could not be read from Netvisor.');
  }
  const answerFlag = (value: string | null) => (value === null ? undefined : value === '1' || value.toLowerCase() === 'true');
  await client.post(
    'product.nv',
    productXml({
      ...rest,
      name,
      group: groupName,
      isActive: rest.isActive ?? answerFlag(textField(base, 'IsActive')),
      isSalesProduct: rest.isSalesProduct ?? answerFlag(textField(base, 'IsSalesProduct')),
    }),
    { method: 'edit', id, useonlyexistingdimensions: 1 },
  );
  return { updated: true, netvisorKey: String(id) };
}

// ---------------------------------------------------------------------------------------------------------------
// Dimensions

export const listDimensionsShape = {
  includeHidden: z.boolean().optional().describe('Also list hidden dimensions and items.'),
};

export async function listDimensions(client: UpstreamClient, input: { includeHidden?: boolean }) {
  return withoutStatus(await client.get('dimensionlist.nv', { showhidden: input.includeHidden ? '1' : undefined }));
}

export const createDimensionItemShape = {
  dimension: shortText(100).describe('Dimension name (the header), such as "Projekti". Must exist.'),
  item: shortText(200).describe('The new item, such as a project name.'),
  code: shortText(50).optional().describe('Code of the item.'),
  parentItem: shortText(200).optional().describe('Parent item, for a hierarchy.'),
};

export async function createDimensionItem(
  client: UpstreamClient,
  input: { dimension: string; item: string; code?: string; parentItem?: string },
) {
  await client.post(
    'dimensionitem.nv',
    xmlDocument(
      group('dimensionitem', [
        el('name', input.dimension),
        el('item', input.item),
        el('code', input.code),
        el('fatheritem', input.parentItem),
      ]),
    ),
    { method: 'add' },
  );
  return { created: true, dimension: input.dimension, item: input.item };
}

export const renameDimensionItemShape = {
  dimension: shortText(100).describe('Dimension name (the header).'),
  item: shortText(200).describe('The current item name.'),
  newItem: shortText(200).describe('The new name.'),
};

export async function renameDimensionItem(client: UpstreamClient, input: { dimension: string; item: string; newItem: string }) {
  await client.post(
    'dimensionitem.nv',
    xmlDocument(group('dimensionitem', [el('name', input.dimension), el('item', input.newItem), el('olditem', input.item)])),
    { method: 'edit' },
  );
  return { updated: true, dimension: input.dimension, item: input.newItem };
}

/** Dimension input for lines, re-exported for the other modules. */
export { dimensionInput, dimensionNodes };
export type { XmlNode };

/** Product groups (getproductgroups.nv), for the group of a new or changed product. */
export async function listProductGroups(client: UpstreamClient) {
  return withoutStatus(await client.get('getproductgroups.nv', { replyoptions: 'ProductGroupHierarchy' }));
}
