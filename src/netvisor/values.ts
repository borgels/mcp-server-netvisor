/**
 * Netvisor's own forms and ours. Netvisor writes amounts with a decimal comma ("1 234,50", "-12,5") and dates either as
 * ANSI ("2026-04-01") or Finnish ("14.4.2026"). Answers in a fixed form use decimal strings with a dot and two decimals
 * and ISO 8601 dates; requests to Netvisor use a decimal dot (the reference's request examples) and ANSI dates.
 */

/**
 * An amount from Netvisor as a decimal string with a dot and exactly two decimals, or null. Read as text, never through
 * a float; more than two decimals that are not zero is null rather than rounded.
 */
export function nvDecimal(value: unknown): string | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e15) return null;
    const hundredths = Math.round(value * 100);
    return Math.abs(value * 100 - hundredths) < 1e-6 ? (hundredths / 100).toFixed(2) : null;
  }
  if (typeof value !== 'string') return null;
  const compact = value.replace(/[\s ]/g, '').replace(',', '.');
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(compact);
  if (!match) return null;
  const [, sign, whole, fraction = ''] = match;
  if (fraction.length > 2 && !/^0+$/.test(fraction.slice(2))) return null;
  const cents = fraction.slice(0, 2).padEnd(2, '0');
  const digits = whole!.replace(/^0+(?=\d)/, '');
  const negative = sign === '-' && !(/^0+$/.test(digits) && /^0+$/.test(cents));
  return `${negative ? '-' : ''}${digits}.${cents}`;
}

/** A decimal string ("12.50", "-3", "1234.5") as integer hundredths, or null. */
export function toCents(value: string | null): bigint | null {
  if (value === null) return null;
  const match = /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const cents = BigInt(match[2]!) * 100n + BigInt((match[3] ?? '').padEnd(2, '0'));
  return match[1] === '-' ? -cents : cents;
}

/** Integer hundredths as a decimal string with two decimals. */
export function fromCents(cents: bigint): string {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  return `${negative ? '-' : ''}${abs / 100n}.${(abs % 100n).toString().padStart(2, '0')}`;
}

/** An amount for a Netvisor request: a decimal string with a dot, as in the reference's request examples ("1234.50"). */
export function toNvAmount(value: string): string {
  return value;
}

/** A date from Netvisor as ISO 8601 (YYYY-MM-DD), or null. Takes "2026-04-01", "14.4.2026" and timestamps of either. */
export function nvDate(value: unknown): string | null {
  const text =
    typeof value === 'string'
      ? value.trim()
      : value && typeof value === 'object' && !Array.isArray(value)
        ? String((value as Record<string, unknown>).value ?? '').trim()
        : '';
  let match = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/.exec(text);
  if (match) return validDate(Number(match[1]), Number(match[2]), Number(match[3]));
  match = /^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:$|\s)/.exec(text);
  if (match) return validDate(Number(match[3]), Number(match[2]), Number(match[1]));
  return null;
}

function validDate(year: number, month: number, day: number): string | null {
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.toISOString().slice(0, 10);
}

/** Today's date in Finland (Europe/Helsinki), where Netvisor's dates are. */
export function todayInFinland(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Helsinki', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Add days to an ISO date. */
export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Days from `from` to `to` (both ISO dates). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** Add months to an ISO date, keeping the day within the month (31 Jan + 1 month is 28/29 Feb). */
export function addMonths(date: string, months: number): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const target = new Date(Date.UTC(y, m - 1 + months, 1));
  const last = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(d, last));
  return target.toISOString().slice(0, 10);
}

/** Whole months from the first to the second date's month (2026-01-15 to 2026-03-01 is 2). */
export function monthsBetween(from: string, to: string): number {
  const [fy, fm] = from.split('-').map(Number) as [number, number];
  const [ty, tm] = to.split('-').map(Number) as [number, number];
  return (ty - fy) * 12 + (tm - fm);
}

/** True for "1", "true", "True", "yes"; false for "0", "false"; null otherwise. */
export function nvBoolean(value: unknown): boolean | null {
  const text = typeof value === 'string' ? value.trim().toLowerCase() : typeof value === 'number' ? String(value) : '';
  if (text === '1' || text === 'true' || text === 'yes' || text === 'kyllä') return true;
  if (text === '0' || text === 'false' || text === 'no' || text === 'ei') return false;
  return null;
}
