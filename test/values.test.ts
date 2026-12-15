import { describe, expect, it } from 'vitest';
import { addMonths, fromCents, nvDate, nvDecimal, toCents } from '../src/netvisor/values.js';
import { el, group, parseXml, xmlDocument } from '../src/netvisor/xml.js';

describe('values', () => {
  it('reads Netvisor amounts as text, never through a float', () => {
    expect(nvDecimal('1 234,5')).toBe('1234.50');
    expect(nvDecimal('-0,10')).toBe('-0.10');
    expect(nvDecimal('9999,0000')).toBe('9999.00');
    expect(nvDecimal('1,005')).toBeNull();
    expect(nvDecimal('abc')).toBeNull();
    expect(fromCents(toCents('0.10')! + toCents('0.20')!)).toBe('0.30');
  });

  it('reads both of Netvisor\'s date forms', () => {
    expect(nvDate('2026-04-01')).toBe('2026-04-01');
    expect(nvDate('1.4.2026')).toBe('2026-04-01');
    expect(nvDate({ value: '31.12.2026', format: 'ansi' })).toBe('2026-12-31');
    expect(nvDate('31.2.2026')).toBeNull();
  });

  it('moves dates by months within the month', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonths('2026-01-01', -18)).toBe('2024-07-01');
  });
});

describe('xml', () => {
  it('escapes text and leaves out what is not given', () => {
    expect(xmlDocument(group('a', [el('b', 'x < y & "z"'), el('c', undefined), el('d', 1, { type: 'netvisor' })]))).toBe(
      '<root><a><b>x &lt; y &amp; &quot;z&quot;</b><d type="netvisor">1</d></a></root>',
    );
  });

  it('parses only a Root answer', () => {
    expect(() => parseXml('<Other/>')).toThrow();
    expect(parseXml('<Root><A x="1">t</A></Root>')).toEqual({ A: { value: 't', x: '1' } });
  });
});
