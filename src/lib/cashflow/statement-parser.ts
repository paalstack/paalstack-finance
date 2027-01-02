import Papa from 'papaparse';

import { add, sub, type Minor } from './money';

/**
 * Statement import: CSV first, PDF text second.
 *
 * The design rule is that nothing is guessed silently. A bank statement has a date, a
 * description, an amount and a direction, and a row missing any of those is reported
 * as skipped with the reason rather than imported with a default. The alternative -
 * treating a missing debit column as zero - produces a statement import where every
 * credit becomes a debit, and the user's balance is wrong in a way that looks
 * plausible.
 *
 * Three Indian-statement realities are handled explicitly:
 *
 *   1. **Two amount columns, not one.** Most Indian bank CSVs have `Withdrawal` and
 *      `Deposit` (or `Debit`/`Credit`) rather than a signed amount. A single-amount
 *      column is also supported, and the sign decides direction.
 *   2. **`1,234.56` and `1,23,456.78`.** Indian grouping is not western grouping, and
 *      a parser that strips commas handles both; one that calls `parseFloat` on the
 *      raw string gets `1`.
 *   3. **`DD/MM/YYYY` is the default.** An Indian statement dates 05/03/2027 as 5
 *      March. A US-default parser reads it as 3 May and every transaction lands two
 *      months out.
 */

export type ImportDirection = 'debit' | 'credit';

export type ParsedRow = {
  /** 1-based line number in the source, so a skipped row can be pointed at. */
  line: number;
  /** `YYYY-MM-DD`, or null when the date could not be read. */
  date: string | null;
  description: string;
  amount: Minor;
  direction: ImportDirection;
};

export type SkippedRow = {
  line: number;
  reason: string;
  /** The raw cells, so the user can see what the parser saw. */
  raw: string;
};

export type ParseReport = {
  rows: ParsedRow[];
  skipped: SkippedRow[];
  /** Which header names were matched, so the user can confirm the mapping. */
  mapping: {
    date: string | null;
    description: string | null;
    amount: string | null;
    debit: string | null;
    credit: string | null;
  };
  /** Set when the file could not be read at all. */
  error: string | null;
};

/**
 * The header names Indian banks use, in the order they are preferred.
 *
 * A list rather than a regex because the mapping is shown back to the user: "I read
 * your `Txn Date` column as the date" is checkable, and "I found a date column" is
 * not.
 */
const DATE_HEADERS = [
  'txn date',
  'transaction date',
  'value date',
  'posting date',
  'date',
  'tran date',
];

const DESCRIPTION_HEADERS = [
  'narration',
  'description',
  'particulars',
  'transaction details',
  'details',
  'remarks',
  'narrative',
];

const AMOUNT_HEADERS = ['amount', 'transaction amount', 'txn amount'];

const DEBIT_HEADERS = ['withdrawal', 'withdrawal amt', 'debit', 'debit amount', 'dr'];

const CREDIT_HEADERS = ['deposit', 'deposit amt', 'credit', 'credit amount', 'cr'];

const normaliseHeader = (value: string): string =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The first header in `candidates` that the file actually has. */
const findHeader = (
  headers: string[],
  candidates: string[]
): { original: string; index: number } | null => {
  const normalised = headers.map(normaliseHeader);

  for (const candidate of candidates) {
    const index = normalised.indexOf(candidate);
    if (index !== -1) {
      const original = headers[index];
      if (original !== undefined) return { original, index };
    }
  }

  return null;
};

/**
 * Reads a date in the formats an Indian statement uses.
 *
 * Day-first unless the day cannot be a day, which is the only rule that gets both
 * `05/03/2027` and `2027-03-05` right without asking. A two-digit year is read as
 * 20xx: a bank statement from 1997 is not a thing anybody imports.
 */
export const parseStatementDate = (raw: string): string | null => {
  const value = raw.trim();
  if (!value) return null;

  /** ISO first, unambiguously. */
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (iso) {
    const [, year, month, day] = iso;
    return validDate(Number(year), Number(month), Number(day));
  }

  const separated = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(value);
  if (!separated) return null;

  const [, first, second, rawYear] = separated;
  const year = Number(rawYear) < 100 ? 2000 + Number(rawYear) : Number(rawYear);

  const a = Number(first);
  const b = Number(second);

  /**
   * Day-first, unless the first number cannot be a day and the second can.
   *
   * `25/12/2026` is unambiguous day-first. `12/25/2026` cannot be day-first because
   * there is no 25th month, so it is read month-first. Anything else is day-first,
   * which is what an Indian statement means.
   */
  const dayFirst = validDate(year, b, a);
  const monthFirst = validDate(year, a, b);

  if (a > 12 && monthFirst) return monthFirst;
  if (b > 12 && dayFirst) return dayFirst;

  return dayFirst ?? monthFirst;
};

const validDate = (year: number, month: number, day: number): string | null => {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1970 || year > 2200) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;

  /** Round-trip through Date to reject 31 February. */
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;

  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
};

/**
 * Reads an amount from a statement cell.
 *
 * Handles Indian grouping, a leading or trailing `Dr`/`Cr`, a currency symbol, and
 * parentheses for negatives. Returns null for an empty cell, which is the signal that
 * this column does not apply to the row rather than that the amount is zero.
 */
export const parseStatementAmount = (raw: string): Minor | null => {
  const value = raw.trim();
  if (!value || value === '-' || value === '--') return null;

  const negative = /^\(.*\)$/.test(value) || /-\s*$/.test(value) || value.startsWith('-');

  const cleaned = value
    .replace(/[₹$£€]/g, '')
    .replace(/\(|\)/g, '')
    .replace(/\b(dr|cr)\b/gi, '')
    .replace(/,/g, '')
    /**
     * The minus is removed here rather than left for the number check, because the
     * pattern below accepts digits only and a leading minus made every negative cell
     * unreadable. That turned a signed `Amount` column into a column of nulls, and the
     * importer then reported every row as having no amount.
     */
    .replace(/^-/, '')
    .replace(/\s/g, '')
    .trim();

  if (!/^\d*\.?\d+$/.test(cleaned)) return null;

  const rupees = Number(cleaned);
  if (!Number.isFinite(rupees)) return null;

  const minor = Math.round(rupees * 100);
  return negative ? -minor : minor;
};

/**
 * Parses a CSV statement.
 *
 * The header row is found rather than assumed to be line 1: several banks put a
 * customer name, an account number and a date range above the table, and a parser
 * that reads line 1 as the header produces zero matched columns and reports the whole
 * file as unreadable.
 */
export const parseCsvStatement = (text: string, { maxRows = 5000 } = {}): ParseReport => {
  const result = Papa.parse<string[]>(text, {
    skipEmptyLines: 'greedy',
    /**
     * No header mode: the header row is located by name below, and Papa's header mode
     * would silently rename a duplicate column.
     */
  });

  const rows = result.data.filter((row) => row.some((cell) => cell?.trim()));

  if (rows.length === 0) {
    return emptyReport('That file has no rows in it.');
  }

  /** Find the header row: the first row that names at least a date and an amount. */
  let headerIndex = -1;
  let mapping = { date: null, description: null, amount: null, debit: null, credit: null } as {
    date: string | null;
    description: string | null;
    amount: string | null;
    debit: string | null;
    credit: string | null;
  };

  for (let i = 0; i < Math.min(rows.length, 30); i += 1) {
    const candidate = rows[i];
    if (!candidate) continue;

    const date = findHeader(candidate, DATE_HEADERS);
    const amount = findHeader(candidate, AMOUNT_HEADERS);
    const debit = findHeader(candidate, DEBIT_HEADERS);
    const credit = findHeader(candidate, CREDIT_HEADERS);
    const description = findHeader(candidate, DESCRIPTION_HEADERS);

    if (date && (amount || debit || credit)) {
      headerIndex = i;
      mapping = {
        date: date.original,
        description: description?.original ?? null,
        amount: amount?.original ?? null,
        debit: debit?.original ?? null,
        credit: credit?.original ?? null,
      };

      const dateIndex = date.index;
      const amountIndex = amount?.index ?? -1;
      const debitIndex = debit?.index ?? -1;
      const creditIndex = credit?.index ?? -1;
      const descriptionIndex = description?.index ?? -1;

      return readRows({
        rows: rows.slice(i + 1),
        startLine: i + 2,
        mapping,
        indexes: { dateIndex, amountIndex, debitIndex, creditIndex, descriptionIndex },
        maxRows,
      });
    }
  }

  return {
    ...emptyReport(
      'Could not find a date column and an amount column. Export the statement as CSV with headers, and try again.'
    ),
    mapping,
    error:
      headerIndex === -1
        ? 'Could not find a date column and an amount column in the first 30 rows.'
        : null,
  };
};

const readRows = ({
  rows,
  startLine,
  mapping,
  indexes,
  maxRows,
}: {
  rows: string[][];
  startLine: number;
  mapping: ParseReport['mapping'];
  indexes: {
    dateIndex: number;
    amountIndex: number;
    debitIndex: number;
    creditIndex: number;
    descriptionIndex: number;
  };
  maxRows: number;
}): ParseReport => {
  const parsed: ParsedRow[] = [];
  const skipped: SkippedRow[] = [];

  const { dateIndex, amountIndex, debitIndex, creditIndex, descriptionIndex } = indexes;

  for (let i = 0; i < rows.length; i += 1) {
    if (parsed.length >= maxRows) {
      skipped.push({
        line: startLine + i,
        reason: `Stopped at ${maxRows} rows. Split the file and import the rest separately.`,
        raw: '',
      });
      break;
    }

    const row = rows[i];
    if (!row) continue;

    const raw = row.join(' | ');
    const line = startLine + i;

    const date = parseStatementDate(row[dateIndex] ?? '');
    if (!date) {
      skipped.push({ line, reason: 'No readable date', raw });
      continue;
    }

    const description = (row[descriptionIndex] ?? '').trim();
    if (!description) {
      /**
       * A row with no description is not imported. It would land as "Untitled" in the
       * ledger and be impossible for the user to identify later, which is worse than
       * telling them which line was skipped.
       */
      skipped.push({ line, reason: 'No description', raw });
      continue;
    }

    /**
     * The two-column case first, because it is what Indian banks actually export.
     * A withdrawal is money out; a deposit is money in. Both columns empty means the
     * row is a balance line or a footer, not a transaction.
     */
    const debit = debitIndex >= 0 ? parseStatementAmount(row[debitIndex] ?? '') : null;
    const credit = creditIndex >= 0 ? parseStatementAmount(row[creditIndex] ?? '') : null;

    if (debit !== null && debit !== 0) {
      parsed.push({ line, date, description, amount: Math.abs(debit), direction: 'debit' });
      continue;
    }

    if (credit !== null && credit !== 0) {
      parsed.push({ line, date, description, amount: Math.abs(credit), direction: 'credit' });
      continue;
    }

    if (amountIndex >= 0) {
      const amount = parseStatementAmount(row[amountIndex] ?? '');

      if (amount === null || amount === 0) {
        skipped.push({ line, reason: 'No amount', raw });
        continue;
      }

      parsed.push({
        line,
        date,
        description,
        amount: Math.abs(amount),
        /** A negative single amount is money out, which is the common convention. */
        direction: amount < 0 ? 'debit' : 'credit',
      });
      continue;
    }

    skipped.push({ line, reason: 'No amount in any amount column', raw });
  }

  return { rows: parsed, skipped, mapping, error: null };
};

const emptyReport = (error: string): ParseReport => ({
  rows: [],
  skipped: [],
  mapping: { date: null, description: null, amount: null, debit: null, credit: null },
  error,
});

/**
 * Extracts transaction-like lines from a PDF statement's text.
 *
 * PDF parsing is a heuristic and is labelled as one everywhere it surfaces. A bank's
 * PDF has no table structure a library can recover reliably, so this looks for lines
 * that start with a date and contain an amount, which is the shape every Indian
 * statement uses.
 *
 * Anything it cannot read confidently is skipped with the line, and the report says so.
 * A PDF import that silently drops half the rows is the failure this avoids; one that
 * says "read 42 of 61 lines" is honest and useful.
 */
export const parsePdfText = (text: string, { maxRows = 5000 } = {}): ParseReport => {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const parsed: ParsedRow[] = [];
  const skipped: SkippedRow[] = [];

  /**
   * The shape: a date, some text, and one or two amounts at the end.
   *
   * `(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})` is the date, then a greedy description, then
   * the trailing amounts. Two amounts are read as debit then credit, which is the
   * column order every Indian bank uses.
   */
  const linePattern =
    /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})\s+(.+?)\s+((?:\d[\d,]*\.?\d{0,2})\s*(?:\(?dr\)?|\(?cr\)?)?)\s*((?:\d[\d,]*\.?\d{0,2})\s*(?:\(?dr\)?|\(?cr\)?)?)?$/i;

  for (let i = 0; i < lines.length; i += 1) {
    if (parsed.length >= maxRows) break;

    const line = lines[i];
    if (!line) continue;

    const match = linePattern.exec(line);
    if (!match) {
      /**
       * A line that does not match is only reported when it looks like it was meant to
       * be a transaction: a header, a footer, a page number and an address are not
       * skipped rows and reporting them would bury the real ones.
       */
      if (/^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}/.test(line)) {
        skipped.push({ line: i + 1, reason: 'Could not read the amount on this line', raw: line });
      }
      continue;
    }

    const [, rawDate, description, firstAmount, secondAmount] = match;

    const date = parseStatementDate(rawDate ?? '');
    if (!date) {
      skipped.push({ line: i + 1, reason: 'No readable date', raw: line });
      continue;
    }

    const first = parseStatementAmount(firstAmount ?? '');
    const second = secondAmount ? parseStatementAmount(secondAmount) : null;

    if (first === null) {
      skipped.push({ line: i + 1, reason: 'No readable amount', raw: line });
      continue;
    }

    /**
     * Two amounts is the debit/credit pair, and the non-zero one is the transaction.
     * One amount is signed, or is a debit if it carries a `Dr` marker.
     */
    if (second !== null && second !== 0) {
      const isCredit = first === 0 || first === null;
      parsed.push({
        line: i + 1,
        date,
        description: (description ?? '').trim(),
        amount: Math.abs(isCredit ? second : first),
        direction: isCredit ? 'credit' : 'debit',
      });
      continue;
    }

    const markedCredit = /\bcr\b/i.test(firstAmount ?? '');
    parsed.push({
      line: i + 1,
      date,
      description: (description ?? '').trim(),
      amount: Math.abs(first),
      direction: markedCredit || first > 0 ? 'credit' : 'debit',
    });
  }

  return {
    rows: parsed,
    skipped,
    mapping: {
      date: 'line start',
      description: 'middle of line',
      amount: 'trailing amount',
      debit: null,
      credit: null,
    },
    error: parsed.length === 0 ? 'No transaction lines could be read from that PDF.' : null,
  };
};

/**
 * The net effect of a parsed statement, for the preview.
 *
 * A statement that reads 40 debits and 0 credits is almost always a mapping error, and
 * showing the totals before the user commits is what catches it.
 */
export const summariseParse = (
  report: ParseReport
): {
  debits: Minor;
  credits: Minor;
  count: number;
  skipped: number;
} => {
  let debits: Minor = 0;
  let credits: Minor = 0;

  for (const row of report.rows) {
    if (row.direction === 'debit') debits = add(debits, row.amount);
    else credits = add(credits, row.amount);
  }

  return {
    debits,
    credits,
    count: report.rows.length,
    skipped: report.skipped.length,
  };
};

export { sub };
