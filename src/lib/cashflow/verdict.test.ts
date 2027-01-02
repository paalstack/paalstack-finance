import { describe, expect, it } from 'vitest';

import { detectBounceRisk } from './bounce-risk';
import { buildForecast } from './forecast';
import { toMinor } from './money';
import { chooseNextAction } from './next-action';
import { type ExpectedCredit, type Obligation } from './types';
import {
  acceptVerdict,
  allowedNumbers,
  buildVerdictFacts,
  buildVerdictPrompt,
  checkVerdictNumbers,
  deterministicVerdict,
  verdictSeverity,
  type VerdictFacts,
} from './verdict';

type Minor = number;

const rupees = (value: number): Minor => toMinor(value);

const facts = (overrides: Partial<VerdictFacts> = {}): VerdictFacts => ({
  currency: 'INR',
  today: '2027-01-02',
  weekStart: '2026-12-28',
  safeToSpend: rupees(1428),
  daysUntilSalary: 9,
  projectedLow: rupees(41250),
  projectedLowDate: '2027-01-08',
  shortfallDate: null,
  atRiskCount: 0,
  riskName: null,
  riskAmount: null,
  riskDate: null,
  fundingNeeded: 0,
  committedUntilSalary: rupees(8750),
  spentLastWeek: rupees(6100),
  leakName: null,
  leakMonthly: null,
  costliestLoanName: null,
  costliestLoanRate: null,
  actionTitle: 'Nothing needs you today',
  actionDetail: 'The next debit is Rent on 2027-01-05.',
  ...overrides,
});

/**
 * The guardrail is the feature. A verdict that reads beautifully and invents a
 * balance is the worst thing this app could ship, so most of these tests are about
 * what the model is *not* allowed to say.
 */
describe('buildVerdictFacts', () => {
  const scenario = ({
    balance,
    obligations = [],
  }: {
    balance: number;
    obligations?: Obligation[];
  }) => {
    const credits: ExpectedCredit[] = [
      {
        id: 'salary',
        name: 'Salary',
        amount: rupees(85000),
        currency: 'INR',
        date: '2027-01-31',
        source: 'recurring',
        sourceId: 'salary',
      },
    ];

    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: rupees(balance),
      currency: 'INR',
      obligations,
      credits,
      dailySpend: 0,
    });

    const risks = detectBounceRisk({ forecast, today: '2027-01-02' });
    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: forecast.safeToSpend,
      spentToday: 0,
    });

    return buildVerdictFacts({
      currency: 'INR',
      today: '2027-01-02',
      weekStart: '2026-12-28',
      forecast,
      risks,
      action,
      spentLastWeek: rupees(6100),
      leak: null,
      costliestLoan: null,
    });
  };

  it('carries the forecast numbers unchanged, not recomputed', () => {
    const built = scenario({ balance: 50000 });

    expect(built.safeToSpend).toBeGreaterThan(0);
    expect(built.projectedLow).toBe(rupees(50000));
    expect(built.atRiskCount).toBe(0);
    expect(built.daysUntilSalary).toBe(29);
  });

  it('carries the debit at risk when there is one', () => {
    const built = scenario({
      balance: 10000,
      obligations: [
        {
          id: 'rent:1',
          kind: 'rent',
          name: 'Rent',
          amount: rupees(25000),
          currency: 'INR',
          dueDate: '2027-01-05',
          accountId: 'a',
          source: 'recurring',
          sourceId: 'rent',
          autoPost: true,
        },
      ],
    });

    expect(built.riskName).toBe('Rent');
    expect(built.riskAmount).toBe(rupees(25000));
    expect(built.fundingNeeded).toBe(rupees(15000));
    expect(built.atRiskCount).toBe(1);
  });
});

describe('verdictSeverity', () => {
  it('is risk when a debit is projected to fail', () => {
    expect(verdictSeverity(facts({ atRiskCount: 1 }))).toBe('risk');
  });

  it('is watch when the balance actually goes under', () => {
    expect(
      verdictSeverity(facts({ projectedLow: rupees(-500), shortfallDate: '2027-01-20' }))
    ).toBe('watch');
  });

  it('is watch when the low leaves less than a day of spending', () => {
    expect(
      verdictSeverity(
        facts({ projectedLow: rupees(600), safeToSpend: rupees(1428), shortfallDate: '2027-01-27' })
      )
    ).toBe('watch');
  });

  it('is not watch for a low that is still comfortable', () => {
    // A low of 41,250 against a daily safe-to-spend of 1,428 is not a warning.
    expect(verdictSeverity(facts({ projectedLow: rupees(41250) }))).toBe('ok');
  });

  it('is ok when nothing is wrong', () => {
    expect(verdictSeverity(facts())).toBe('ok');
  });

  it('does not depend on the model, only on the ledger', () => {
    // The same facts always produce the same severity, which is what makes the
    // card's colour trustworthy.
    expect(verdictSeverity(facts({ atRiskCount: 2 }))).toBe(
      verdictSeverity(facts({ atRiskCount: 2 }))
    );
  });
});

describe('deterministicVerdict', () => {
  it('names the amount to move when a debit is at risk', () => {
    const verdict = deterministicVerdict(
      facts({
        atRiskCount: 1,
        riskName: 'Rent',
        riskDate: '2027-01-05',
        riskAmount: rupees(25000),
        fundingNeeded: rupees(15000),
      })
    );

    expect(verdict.headline).toContain('15,000');
    expect(verdict.headline).toContain('Rent');
    expect(verdict.body).toContain('2027-01-05');
    expect(verdict.severity).toBe('risk');
    expect(verdict.generatedBy).toBe('deterministic');
  });

  it('reports the low point when the balance gets thin', () => {
    const verdict = deterministicVerdict(
      facts({
        projectedLow: rupees(900),
        projectedLowDate: '2027-01-09',
        safeToSpend: rupees(1428),
        shortfallDate: '2027-01-09',
      })
    );

    expect(verdict.headline).toContain('900');
    expect(verdict.body).toContain('2027-01-09');
    expect(verdict.severity).toBe('watch');
  });

  it('says the user is covered when the week is clear, with the daily number', () => {
    const verdict = deterministicVerdict(facts());

    expect(verdict.headline).toContain('covered');
    expect(verdict.body).toContain('1,428');
    expect(verdict.severity).toBe('ok');
  });

  it('mentions an unused subscription when one was found', () => {
    const verdict = deterministicVerdict(facts({ leakName: 'Netflix', leakMonthly: rupees(649) }));

    expect(verdict.body).toContain('Netflix');
    expect(verdict.body).toContain('649');
  });

  it('is a real verdict, not a placeholder', () => {
    const verdict = deterministicVerdict(facts());
    expect(verdict.body.length).toBeGreaterThan(60);
    expect(verdict.nextAction).toBe('Nothing needs you today');
  });
});

describe('checkVerdictNumbers', () => {
  it('accepts text built from the facts', () => {
    const check = checkVerdictNumbers('You have 1,428 a day until salary in 9 days.', facts());
    expect(check.ok).toBe(true);
  });

  it('accepts the plain and grouped forms of the same amount', () => {
    expect(checkVerdictNumbers('1428 a day.', facts()).ok).toBe(true);
    expect(checkVerdictNumbers('1,428 a day.', facts()).ok).toBe(true);
  });

  it('accepts an amount written in rupees rather than paise', () => {
    // The fact is 142800 paise; a model writing 1428 rupees is correct.
    expect(checkVerdictNumbers('You can spend 1428 today.', facts()).ok).toBe(true);
  });

  it('rejects an invented amount', () => {
    /**
     * Asserted on the whole union in one matcher rather than with an `if` around a
     * second expect. A conditional assertion silently passes when the branch is not
     * taken, which is exactly the failure mode this test exists to catch.
     */
    expect(checkVerdictNumbers('You have 2,500 a day until salary.', facts())).toMatchObject({
      ok: false,
      offending: expect.arrayContaining(['2,500']),
    });
  });

  it('rejects a rounded version of a real number', () => {
    // 1,400 is not 1,428, and a finance app does not get to round a safe-to-spend
    // figure down to a nicer-looking one.
    const check = checkVerdictNumbers('About 1,400 a day.', facts());
    expect(check.ok).toBe(false);
    expect(check).toMatchObject({ offending: expect.arrayContaining(['1,400']) });
  });

  it('allows the dates it was given', () => {
    expect(checkVerdictNumbers('The low is on 2027-01-08.', facts()).ok).toBe(true);
  });

  it('reports every offending number, not just the first', () => {
    expect(checkVerdictNumbers('Spend 3000 and save 7000.', facts())).toMatchObject({
      ok: false,
      offending: expect.arrayContaining(['3000', '7000']),
    });
  });

  it('accepts text with no numbers at all', () => {
    expect(checkVerdictNumbers('You are covered until salary.', facts()).ok).toBe(true);
  });
});

describe('allowedNumbers', () => {
  it('includes the risk amount and the leak when they exist', () => {
    const allowed = allowedNumbers(facts({ riskAmount: rupees(25000), leakMonthly: rupees(649) }));

    expect(allowed.has('2500000')).toBe(true);
    expect(allowed.has('25000')).toBe(true);
    expect(allowed.has('64900')).toBe(true);
    expect(allowed.has('649')).toBe(true);
  });

  it('does not include a number that is not in the facts', () => {
    expect(allowedNumbers(facts()).has('9999')).toBe(false);
  });
});

describe('acceptVerdict', () => {
  it('accepts model text that uses only real numbers', () => {
    const verdict = acceptVerdict({
      facts: facts(),
      candidate: {
        headline: 'Covered until salary',
        body: 'You have 1,428 a day, and 8,750 is already committed.',
      },
    });

    expect(verdict.generatedBy).toBe('model');
    expect(verdict.rejection).toBeNull();
    expect(verdict.headline).toBe('Covered until salary');
  });

  it('falls back to the deterministic text when the model invents a number', () => {
    const verdict = acceptVerdict({
      facts: facts(),
      candidate: {
        headline: 'You are fine',
        body: 'You have 42,000 spare this week.',
      },
    });

    expect(verdict.generatedBy).toBe('deterministic');
    expect(verdict.rejection).toContain('42,000');
    expect(verdict.body).not.toContain('42,000');
  });

  it('falls back when the headline alone carries the invented number', () => {
    const verdict = acceptVerdict({
      facts: facts(),
      candidate: { headline: '5,000 a day', body: 'You are covered until salary.' },
    });

    expect(verdict.generatedBy).toBe('deterministic');
    expect(verdict.rejection).toContain('5,000');
  });

  it('takes the severity from the ledger, never from the model', () => {
    const verdict = acceptVerdict({
      facts: facts({ atRiskCount: 1, riskName: 'Rent', riskDate: '2027-01-05' }),
      candidate: {
        headline: 'Everything is fine',
        body: 'You have 1,428 a day and nothing is due.',
      },
    });

    // The model is allowed to write the sentence; it is not allowed to change the
    // colour of the card.
    expect(verdict.severity).toBe('risk');
  });

  it('falls back cleanly when no candidate came back at all', () => {
    const verdict = acceptVerdict({ facts: facts(), candidate: null });

    expect(verdict.generatedBy).toBe('deterministic');
    expect(verdict.rejection).toBeNull();
    expect(verdict.severity).toBe('ok');
  });

  it('uses the ledger action when the model does not supply one', () => {
    const verdict = acceptVerdict({
      facts: facts(),
      candidate: { headline: 'Covered', body: 'You are covered until salary.' },
    });

    expect(verdict.nextAction).toBe('Nothing needs you today');
  });
});

describe('buildVerdictPrompt', () => {
  it('states the no-invention rule as a hard rule', () => {
    const prompt = buildVerdictPrompt({ facts: facts(), language: 'en' });
    expect(prompt.system).toContain('Use only the numbers in the FACTS block');
  });

  it('forbids investment and loan recommendations', () => {
    const prompt = buildVerdictPrompt({ facts: facts(), language: 'en' });
    expect(prompt.system).toMatch(/Never recommend a specific investment/i);
    expect(prompt.system).toMatch(/Never suggest borrowing/i);
  });

  it('asks for Tamil when the user chose Tamil', () => {
    const prompt = buildVerdictPrompt({ facts: facts(), language: 'ta' });
    expect(prompt.system).toContain('Tamil');
  });

  it('puts the real numbers in the user turn, formatted for reading', () => {
    const prompt = buildVerdictPrompt({ facts: facts(), language: 'en' });
    expect(prompt.user).toContain('₹1,428');
    expect(prompt.user).toContain('2027-01-08');
  });

  it('tells the model there is no at-risk debit rather than omitting the field', () => {
    const prompt = buildVerdictPrompt({ facts: facts(), language: 'en' });
    expect(prompt.user).toContain('"debitAtRisk": null');
  });
});
