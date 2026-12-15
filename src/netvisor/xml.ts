import { XMLParser } from 'fast-xml-parser';

/**
 * Netvisor speaks XML in both directions. Requests are built here from ordered nodes, because Netvisor validates every
 * request against its DTD or XSD and a DTD fixes the order of the elements. Answers are parsed into plain objects: an
 * element with attributes becomes `{ value, <attribute>: ... }`, an element without becomes its text, and a repeated
 * element becomes an array (asArray turns a single one into an array of one).
 */

/** One element: its name, its attributes, and its text or child elements, in order. */
export interface XmlNode {
  readonly name: string;
  readonly attrs?: Readonly<Record<string, string | number | undefined>>;
  readonly text?: string | number;
  readonly children?: ReadonlyArray<XmlNode | undefined | false>;
}

/** An element with text, or nothing when the value is undefined (an optional element left out). */
export function el(
  name: string,
  value: string | number | undefined | null,
  attrs?: Record<string, string | number | undefined>,
): XmlNode | undefined {
  if (value === undefined || value === null) return undefined;
  return attrs ? { name, text: value, attrs } : { name, text: value };
}

/** An element with child elements; left out when every child is left out and `keepEmpty` is not set. */
export function group(
  name: string,
  children: ReadonlyArray<XmlNode | undefined | false>,
  options: { attrs?: Record<string, string | number | undefined>; keepEmpty?: boolean } = {},
): XmlNode | undefined {
  const present = children.filter((child): child is XmlNode => Boolean(child));
  if (present.length === 0 && !options.keepEmpty) return undefined;
  return { name, children: present, ...(options.attrs ? { attrs: options.attrs } : {}) };
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** Characters XML 1.0 cannot carry at all; they are removed rather than sent. */
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g;

function textOf(value: string | number): string {
  return escapeXml(String(value).replace(INVALID_XML_CHARS, ''));
}

function render(node: XmlNode): string {
  const attrs = Object.entries(node.attrs ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}="${textOf(value as string | number)}"`)
    .join('');
  if (node.children !== undefined) {
    const inner = node.children.filter((child): child is XmlNode => Boolean(child)).map(render).join('');
    return `<${node.name}${attrs}>${inner}</${node.name}>`;
  }
  return `<${node.name}${attrs}>${node.text === undefined ? '' : textOf(node.text)}</${node.name}>`;
}

/** The request body: `<root>` with the given elements, no XML declaration (as Netvisor's examples). */
export function xmlDocument(...children: Array<XmlNode | undefined>): string {
  return render({ name: 'root', children });
}

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '',
  textNodeName: 'value',
  parseTagValue: false,
  parseAttributeValue: false,
  trimValues: true,
  processEntities: true,
  htmlEntities: false,
  ignoreDeclaration: true,
  ignorePiTags: true,
});

/** Thrown when an answer is not well-formed XML of the expected kind; the text is ours, never the answer's. */
export class NetvisorAnswerError extends Error {
  constructor() {
    super('Netvisor answered without the expected XML.');
    this.name = 'NetvisorAnswerError';
  }
}

/**
 * Parse Netvisor's answer. A document type declaration is refused before parsing (no entity expansion), and the root
 * must be `<Root>`.
 */
export function parseXml(text: string): Record<string, unknown> {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw new NetvisorAnswerError();
  let parsed: unknown;
  try {
    parsed = parser.parse(text);
  } catch {
    throw new NetvisorAnswerError();
  }
  const root = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>).Root ?? (parsed as Record<string, unknown>).root : undefined;
  if (root === '' ) return {};
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new NetvisorAnswerError();
  return root as Record<string, unknown>;
}

/** A value as an array: undefined and '' are none, an array stays, anything else is one. */
export function asArray<T = unknown>(value: unknown): T[] {
  if (value === undefined || value === null || value === '') return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}

/** An object field, case-insensitive (Netvisor's casing varies between resources). */
export function field(record: unknown, name: string): unknown {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return undefined;
  const obj = record as Record<string, unknown>;
  if (Object.hasOwn(obj, name)) return obj[name];
  const lower = name.toLowerCase();
  const key = Object.keys(obj).find(k => k.toLowerCase() === lower);
  return key === undefined ? undefined : obj[key];
}

/** The text of an element: its own text, or `value` when it has attributes. Empty is null. */
export function textValue(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'object' && !Array.isArray(value)) return textValue((value as Record<string, unknown>).value);
  return null;
}

/** The text of a field of a record (see field and textValue). */
export function textField(record: unknown, name: string): string | null {
  return textValue(field(record, name));
}
