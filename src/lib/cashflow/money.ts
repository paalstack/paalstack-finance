/**
 * Money as integer minor units.
 *
 * The rule for this product is that money is never a float. `numeric(15,2)` in
 * Postgres already stores it exactly, but every read converts it to a JS number,
 * and `0.1 + 0.2` is not `0.3`. In a dashboard that is invisible; in a
 * "will this EMI bounce" answer it is the whole point. A balance computed as
 * 41999.999999999996 instead of 42000 crosses a comparison the wrong way and
 * tells somebody their rent is safe when it is not.
 *
 * So the cash-flow and debt engines work in paise (integer minor units), and the
 * only place a float appears is the final `Intl.NumberFormat` call that turns it
 * back into a string for a human to read.
 *
 * `Minor` is a plain number, not a bigint, deliberately. The largest amount this
 * app handles is a home loan in rupees: 10 crore is 10^11 paise, well inside
 * `Number.MAX_SAFE_INTEGER` (9.007e15). A bigint would be safer still and would
 * make every call site pay for it with conversions and serialisation problems,
 * for a headroom this product will never use.
 */

/** An integer count of the currency's smallest unit: paise for INR, cents for USD. */
export type Minor = number;

/** A currency whose minor unit is 1/100 of the major unit. */
const MINOR_PER_MAJOR = 100;

const assertInteger = (value: Minor): Minor => {
  if (!Number.isInteger(value)) {
    throw new TypeError(`Money must be integer minor units, received ${value}`);
  }
  return value;
};

/**
 * Parses a decimal string (what the driver returns for `numeric`) into minor
 * units, exactly.
 *
 * String in rather than number in, because by the time a `numeric` column is a
 * JS number the precision is already gone. Parsing the digits directly means
 * `"41999.99"` becomes `4199999` by string arithmetic and never passes through
 * a float.
 *
 * Rounding is half-up on the third decimal, which is what a bank statement
 * shows. A third decimal only appears from a division (an interest split), and
 * those call sites already round explicitly; this is the safety net.
 */
export const toMinor = (value: string | number | null | undefined): Minor => {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`Money must be finite, received ${value}`);
    return Math.round(value * MINOR_PER_MAJOR);
  }

  const trimmed = value.trim();
  const match = /^(-)?(\d*)(?:\.(\d*))?$/.exec(trimmed);
  if (!match) throw new TypeError(`Not a decimal amount: ${JSON.stringify(value)}`);

  const [, sign, whole = '', fraction = ''] = match;
  if (whole === '' && fraction === '') throw new TypeError(`Not a decimal amount: ${value}`);

  const major = Number(whole === '' ? '0' : whole);
  if (!Number.isSafeInteger(major)) throw new TypeError(`Amount out of range: ${value}`);

  const padded = `${fraction}000`.slice(0, 3);
  const hundredths = Number(padded.slice(0, 2));
  const thousandths = Number(padded.slice(2, 3));
  const rounded = hundredths + (thousandths >= 5 ? 1 : 0);

  const minor = major * MINOR_PER_MAJOR + rounded;
  return assertInteger(sign === '-' ? -minor : minor);
};

/** Minor units back to a decimal string, for writing to a `numeric` column. */
export const fromMinor = (value: Minor): string => {
  assertInteger(value);
  const negative = value < 0;
  const abs = Math.abs(value);
  const whole = Math.floor(abs / MINOR_PER_MAJOR);
  const fraction = abs % MINOR_PER_MAJOR;
  return `${negative ? '-' : ''}${whole}.${String(fraction).padStart(2, '0')}`;
};

/** Minor units as a plain number of major units. Only for display or a chart. */
export const toMajor = (value: Minor): number => value / MINOR_PER_MAJOR;

export const add = (...values: Minor[]): Minor => assertInteger(values.reduce((a, b) => a + b, 0));

export const sub = (a: Minor, b: Minor): Minor => assertInteger(a - b);

export const sum = (values: Minor[]): Minor => add(...values);

/**
 * `amount` scaled by a percentage, rounded half-up to the paise.
 *
 * Used for the interest split on an amortisation row and for a percentage
 * buffer. Rounding here rather than at the end is what keeps a schedule's rows
 * summing to the loan's own total: each row is rounded once and then carried,
 * not re-derived from an unrounded running value.
 */
export const percentOf = (amount: Minor, percent: number): Minor => {
  assertInteger(amount);
  return Math.round((amount * percent) / 100);
};

/**
 * A loan's periodic interest, rounded half-up.
 *
 * `annualRate` is a percentage (12.5 means 12.5% a year), not a fraction,
 * because that is what the form asks for and what the user typed. Monthly
 * reducing balance is `annualRate / 12`, the convention Indian lenders quote.
 */
export const monthlyInterest = (principal: Minor, annualRate: number): Minor => {
  assertInteger(principal);
  return Math.round((principal * annualRate) / 1200);
};

export const min = (a: Minor, b: Minor): Minor => (a < b ? a : b);

export const max = (a: Minor, b: Minor): Minor => (a > b ? a : b);

export const isNegative = (value: Minor): boolean => value < 0;

/**
 * Formats minor units for a human.
 *
 * `en-IN` groups in lakhs and crores, which is the grouping the target user
 * reads without translating. No decimals when the amount has none, because
 * `₹42,000.00` in a headline is noise; the paise show up when they exist.
 */
export const formatMinor = (
  value: Minor,
  {
    currency = 'INR',
    locale = 'en-IN',
    compact = false,
  }: { currency?: string; locale?: string; compact?: boolean } = {}
): string => {
  const major = toMajor(value);
  return new Intl.NumberFormat(locale, {
    style: 'currency',
    currency,
    ...(compact && { notation: 'compact', compactDisplay: 'short' }),
    minimumFractionDigits: Number.isInteger(major) ? 0 : 2,
    maximumFractionDigits: 2,
  }).format(major);
};
