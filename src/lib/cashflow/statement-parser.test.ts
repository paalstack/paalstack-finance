import { describe, expect, it } from 'vitest';

import { toMinor } from './money';
import {
  parseCsvStatement,
  parsePdfText,
  parseStatementAmount,
  parseStatementDate,
  summariseParse,
} from './statement-parser';

type Minor = number;

const rupees = (value: number): Minor => toMinor(value);

/**
 * The import parser, tested on the shapes Indian banks actually produce.
 *
 * Every one of these is a real failure mode: day-first dates, lakh grouping, two
 * amount columns, preamble rows above the header, and a footer that looks like a
 * transaction.
 */

describe('parseStatementDate', () => {
  it('reads ISO dates', () => {
    expect(parseStatementDate('2027-01-05')).toBe('2027-01-05');
  });

  it('reads day-first dates, which is what an Indian statement means', () => {
    expect(parseStatementDate('05/03/2027')).toBe('2027-03-05');
    expect(parseStatementDate('25/12/2026')).toBe('2026-12-25');
    expect(parseStatementDate('05-03-2027')).toBe('2027-03-05');
    expect(parseStatementDate('5.3.2027')).toBe('2027-03-05');
  });

  it('reads month-first only when day-first is impossible', () => {
    // 25 cannot be a month, so 12/25 is December 25th.
    expect(parseStatementDate('12/25/2026')).toBe('2026-12-25');
  });

  it('treats an ambiguous date as day-first, not month-first', () => {
    // 03/04 is 3 April in India, not 4 March.
    expect(parseStatementDate('03/04/2027')).toBe('2027-04-03');
  });

  it('expands a two-digit year', () => {
    expect(parseStatementDate('05/03/27')).toBe('2027-03-05');
  });

  it('rejects a date that does not exist', () => {
    expect(parseStatementDate('31/02/2027')).toBeNull();
    expect(parseStatementDate('00/01/2027')).toBeNull();
    // 13 cannot be a month, so this one really is 13 May and is read month-first.
    // A date the parser cannot place at all is the case that must be null.
    expect(parseStatementDate('05/13/2027')).toBe('2027-05-13');
    expect(parseStatementDate('45/45/2027')).toBeNull();
  });

  it('returns null for something that is not a date', () => {
    expect(parseStatementDate('')).toBeNull();
    expect(parseStatementDate('Opening Balance')).toBeNull();
  });
});

describe('parseStatementAmount', () => {
  it('reads a plain amount', () => {
    expect(parseStatementAmount('1234.56')).toBe(rupees(1234.56));
    expect(parseStatementAmount('500')).toBe(rupees(500));
  });

  it('reads Indian lakh grouping', () => {
    expect(parseStatementAmount('1,23,456.78')).toBe(rupees(123456.78));
    expect(parseStatementAmount('12,34,567')).toBe(rupees(1234567));
  });

  it('reads western grouping too, because some exports use it', () => {
    expect(parseStatementAmount('1,234,567.89')).toBe(rupees(1234567.89));
  });

  it('reads a currency symbol and a Dr/Cr marker', () => {
    expect(parseStatementAmount('₹1,000.00')).toBe(rupees(1000));
    expect(parseStatementAmount('1,000.00 Dr')).toBe(rupees(1000));
    expect(parseStatementAmount('500 Cr')).toBe(rupees(500));
  });

  it('reads parentheses as negative, which is the accounting convention', () => {
    expect(parseStatementAmount('(1,000.00)')).toBe(rupees(-1000));
  });

  it('reads a leading minus', () => {
    expect(parseStatementAmount('-500.50')).toBe(rupees(-500.5));
  });

  it('returns null for an empty cell, which means "not this column"', () => {
    expect(parseStatementAmount('')).toBeNull();
    expect(parseStatementAmount('-')).toBeNull();
    expect(parseStatementAmount('   ')).toBeNull();
  });

  it('returns null rather than a wrong number for text', () => {
    expect(parseStatementAmount('Balance b/f')).toBeNull();
  });
});

describe('parseCsvStatement', () => {
  const twoColumn = `Date,Narration,Withdrawal,Deposit,Balance
05/01/2027,UPI-SWIGGY,450.00,,50000.00
06/01/2027,SALARY ACME,,85000.00,135000.00
07/01/2027,RENT TRANSFER,25000.00,,110000.00`;

  it('reads a two-column Indian bank export', () => {
    const report = parseCsvStatement(twoColumn);

    expect(report.error).toBeNull();
    expect(report.rows).toHaveLength(3);

    expect(report.rows[0]).toMatchObject({
      date: '2027-01-05',
      description: 'UPI-SWIGGY',
      amount: rupees(450),
      direction: 'debit',
    });

    expect(report.rows[1]).toMatchObject({
      description: 'SALARY ACME',
      amount: rupees(85000),
      direction: 'credit',
    });
  });

  it('reports which columns it matched, so the user can check the mapping', () => {
    const report = parseCsvStatement(twoColumn);

    expect(report.mapping.date).toBe('Date');
    expect(report.mapping.description).toBe('Narration');
    expect(report.mapping.debit).toBe('Withdrawal');
    expect(report.mapping.credit).toBe('Deposit');
  });

  it('finds the header below a preamble', () => {
    const withPreamble = `HDFC Bank
Account: XX1234
Statement period: 01/01/2027 to 31/01/2027

Txn Date,Description,Debit,Credit
05/01/2027,SWIGGY,450.00,
06/01/2027,SALARY,,85000.00`;

    const report = parseCsvStatement(withPreamble);

    expect(report.error).toBeNull();
    expect(report.rows).toHaveLength(2);
  });

  it('reads a single signed amount column', () => {
    const signed = `Date,Description,Amount
05/01/2027,SWIGGY,-450.00
06/01/2027,SALARY,85000.00`;

    const report = parseCsvStatement(signed);

    expect(report.rows[0]?.direction).toBe('debit');
    expect(report.rows[1]?.direction).toBe('credit');
  });

  it('skips a row with no date and says which line it was', () => {
    const withFooter = `Date,Narration,Withdrawal,Deposit
05/01/2027,SWIGGY,450.00,
,CLOSING BALANCE,,50000.00`;

    const report = parseCsvStatement(withFooter);

    expect(report.rows).toHaveLength(1);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.reason).toContain('date');
  });

  it('skips a row with no description rather than importing "Untitled"', () => {
    const noDescription = `Date,Narration,Withdrawal,Deposit
05/01/2027,,450.00,`;

    const report = parseCsvStatement(noDescription);

    expect(report.rows).toHaveLength(0);
    expect(report.skipped[0]?.reason).toContain('description');
  });

  it('skips a row with no amount in either column', () => {
    const noAmount = `Date,Narration,Withdrawal,Deposit
05/01/2027,SWIGGY,,`;

    const report = parseCsvStatement(noAmount);

    expect(report.rows).toHaveLength(0);
    expect(report.skipped[0]?.reason).toContain('amount');
  });

  it('says so plainly when there is no header it recognises', () => {
    const garbage = `one,two,three
1,2,3`;

    const report = parseCsvStatement(garbage);

    expect(report.rows).toHaveLength(0);
    expect(report.error).toContain('date column and an amount column');
  });

  it('says so plainly when the file is empty', () => {
    const report = parseCsvStatement('');
    expect(report.error).toContain('no rows');
  });

  it('stops at the row cap and says so rather than silently truncating', () => {
    const rows = ['Date,Narration,Withdrawal'];
    for (let i = 0; i < 10; i += 1) rows.push(`0${(i % 9) + 1}/01/2027,ITEM ${i},100.00`);

    const report = parseCsvStatement(rows.join('\n'), { maxRows: 5 });

    expect(report.rows).toHaveLength(5);
    expect(report.skipped.at(-1)?.reason).toContain('Stopped at 5 rows');
  });
});

describe('parsePdfText', () => {
  it('reads a date, a description and a trailing amount', () => {
    const text = `Statement of Account
05/01/2027 UPI-SWIGGY BANGALORE 450.00
06/01/2027 SALARY ACME CORP 85,000.00`;

    const report = parsePdfText(text);

    expect(report.rows.length).toBeGreaterThanOrEqual(1);
    expect(report.rows[0]?.date).toBe('2027-01-05');
    expect(report.rows[0]?.amount).toBe(rupees(450));
  });

  it('reports a line that starts with a date but cannot be read', () => {
    const text = `05/01/2027 SOMETHING UNREADABLE ###`;

    const report = parsePdfText(text);

    expect(report.rows).toHaveLength(0);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.line).toBe(1);
  });

  it('does not report headers and footers as skipped transactions', () => {
    const text = `Statement of Account
Account Number: 12345678
Page 1 of 3`;

    const report = parsePdfText(text);

    expect(report.rows).toHaveLength(0);
    expect(report.skipped).toHaveLength(0);
  });

  it('says plainly when nothing could be read at all', () => {
    const report = parsePdfText('just some prose with no transactions in it');
    expect(report.error).toContain('No transaction lines');
  });
});

describe('summariseParse', () => {
  it('totals debits and credits separately for the preview', () => {
    const report = parseCsvStatement(`Date,Narration,Withdrawal,Deposit
05/01/2027,SWIGGY,450.00,
06/01/2027,SALARY,,85000.00
07/01/2027,RENT,25000.00,`);

    const summary = summariseParse(report);

    expect(summary.count).toBe(3);
    expect(summary.debits).toBe(rupees(25450));
    expect(summary.credits).toBe(rupees(85000));
  });

  it('counts skipped rows so the preview can warn about them', () => {
    const report = parseCsvStatement(`Date,Narration,Withdrawal
05/01/2027,SWIGGY,450.00
not-a-date,BROKEN,100.00`);

    expect(summariseParse(report).skipped).toBe(1);
  });
});
