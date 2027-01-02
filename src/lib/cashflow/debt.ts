import { add, monthlyInterest, sub, sum, type Minor } from './money';

/**
 * Loan arithmetic: amortisation, interest already paid, payoff order and what a
 * prepayment saves.
 *
 * The competitor gap this closes is specific. YNAB has a loan planner for one
 * loan; every Indian app shows an EMI amount and a due date. None of them answer
 * the two questions an EMI-heavy household actually has: *which loan should I
 * clear first* and *what does 50,000 extra now actually save me*.
 *
 * Two conventions are fixed here and stated because a wrong one produces a
 * number that looks plausible and is off by lakhs:
 *
 *   1. **Monthly reducing balance.** Interest each month is
 *      `outstanding * annualRate / 1200`, rounded to the paisa. That is what
 *      Indian banks quote as "reducing" and what a statement shows.
 *   2. **The last instalment is the remainder.** A schedule built from a rounded
 *      EMI never lands exactly on zero, so the final row is whatever is left. The
 *      alternative, adjusting every row by a paisa, produces a table where the
 *      interest column no longer matches the statement.
 */

export type AmortisationRow = {
  /** 1-based instalment number. */
  period: number;
  openingBalance: Minor;
  emi: Minor;
  interest: Minor;
  principal: Minor;
  closingBalance: Minor;
};

export type AmortisationSchedule = {
  rows: AmortisationRow[];
  totalInterest: Minor;
  totalPrincipal: Minor;
  /** Actual number of instalments, which can differ from the quoted tenure. */
  months: number;
  /** True when the EMI does not cover the monthly interest, so the loan never ends. */
  neverRepaid: boolean;
};

export type LoanInput = {
  id: string;
  name: string;
  principal: Minor;
  /** Outstanding balance today. Falls back to `principal` when unknown. */
  outstanding: Minor;
  annualRate: number;
  emi: Minor;
  /** Remaining instalments the lender quoted. Used only as a sanity bound. */
  remainingMonths?: number;
};

const MAX_PERIODS = 720;

/**
 * The full amortisation table from today's outstanding balance.
 *
 * Walks month by month rather than using the closed-form formula, because the
 * closed form assumes the EMI is exactly right. A real loan's EMI is rounded to
 * the rupee and a real balance has a part-instalment already paid, so the walk is
 * the only version that reconciles with a statement. The loop is bounded at 720
 * periods, which is a 60-year loan: a row limit, not a business rule.
 */
export const amortise = ({
  outstanding,
  annualRate,
  emi,
  maxPeriods = MAX_PERIODS,
}: {
  outstanding: Minor;
  annualRate: number;
  emi: Minor;
  maxPeriods?: number;
}): AmortisationSchedule => {
  const rows: AmortisationRow[] = [];
  let balance = outstanding;
  let totalInterest = 0;
  let totalPrincipal = 0;
  let neverRepaid = false;

  if (emi <= 0) {
    return { rows, totalInterest: 0, totalPrincipal: 0, months: 0, neverRepaid: true };
  }

  for (let period = 1; period <= maxPeriods && balance > 0; period += 1) {
    const interest = monthlyInterest(balance, annualRate);

    /**
     * An EMI that does not cover the interest grows the balance. Reporting that
     * as a 720-month schedule would be worse than useless: it would show a loan
     * that never closes as one that closes in sixty years.
     */
    if (emi <= interest) {
      neverRepaid = true;
      break;
    }

    /** The final instalment is whatever is left, plus its interest. */
    const isLast = balance + interest <= emi;
    const payment = isLast ? add(balance, interest) : emi;
    const principalPaid = sub(payment, interest);
    const closingBalance = Math.max(0, sub(balance, principalPaid));

    rows.push({
      period,
      openingBalance: balance,
      emi: payment,
      interest,
      principal: principalPaid,
      closingBalance,
    });

    totalInterest = add(totalInterest, interest);
    totalPrincipal = add(totalPrincipal, principalPaid);
    balance = closingBalance;
  }

  return {
    rows,
    totalInterest,
    totalPrincipal,
    months: rows.length,
    neverRepaid,
  };
};

/** Total interest over the life of a loan, from today's balance. */
export const totalInterest = (loan: LoanInput): Minor =>
  amortise({ outstanding: loan.outstanding, annualRate: loan.annualRate, emi: loan.emi })
    .totalInterest;

/**
 * Interest paid so far, from the loan's own start.
 *
 * Derived from principal repaid rather than summed from `loan_payments`, because
 * most users will never record a payment and an answer of "0 interest paid" for a
 * two-year-old loan is worse than an estimate. When payments *are* recorded the
 * caller can sum them instead; this is the fallback that always has an answer.
 *
 * The distinction is stated in the UI as "about" when it is derived.
 */
export const interestPaidSoFar = ({
  originalPrincipal,
  outstanding,
  totalInterestOverLife,
  totalPrincipalOverLife,
}: {
  originalPrincipal: Minor;
  outstanding: Minor;
  totalInterestOverLife: Minor;
  totalPrincipalOverLife: Minor;
}): Minor => {
  if (totalPrincipalOverLife <= 0) return 0;

  const repaid = Math.max(0, sub(originalPrincipal, outstanding));
  /** Straight-line apportionment of interest to principal repaid. */
  return Math.round((totalInterestOverLife * repaid) / totalPrincipalOverLife);
};

export type PayoffStrategy = 'avalanche' | 'snowball';

export type PayoffPlan = {
  strategy: PayoffStrategy;
  /** Loans in the order the extra money should go. */
  order: {
    loanId: string;
    name: string;
    annualRate: number;
    outstanding: Minor;
    emi: Minor;
    rank: number;
  }[];
  /** Total monthly EMI, which is the floor the plan works above. */
  monthlyOutflow: Minor;
  /** Total interest if every loan runs to term with no extra payment. */
  baselineInterest: Minor;
  /** Months until the last loan closes with no extra payment. */
  baselineMonths: number;
};

/**
 * The order to clear loans in.
 *
 * Avalanche first, by rate descending, because it costs the least. Snowball, by
 * balance ascending, is offered because it produces a closed loan sooner and
 * people stick to it; the plan states which it used and the interest difference,
 * so the choice is the user's and not a hidden assumption.
 *
 * A loan with a zero balance is excluded: it is closed, and listing it first
 * would tell somebody to pay off a debt they do not have.
 */
export const payoffOrder = ({
  loans,
  strategy = 'avalanche',
}: {
  loans: LoanInput[];
  strategy?: PayoffStrategy;
}): PayoffPlan => {
  const open = loans.filter((loan) => loan.outstanding > 0);

  const sorted = [...open].sort((a, b) => {
    if (strategy === 'avalanche') {
      return b.annualRate - a.annualRate || a.outstanding - b.outstanding;
    }
    return a.outstanding - b.outstanding || b.annualRate - a.annualRate;
  });

  const schedules = open.map((loan) =>
    amortise({ outstanding: loan.outstanding, annualRate: loan.annualRate, emi: loan.emi })
  );

  return {
    strategy,
    order: sorted.map((loan, index) => ({
      loanId: loan.id,
      name: loan.name,
      annualRate: loan.annualRate,
      outstanding: loan.outstanding,
      emi: loan.emi,
      rank: index + 1,
    })),
    monthlyOutflow: sum(open.map((loan) => loan.emi)),
    baselineInterest: sum(schedules.map((s) => s.totalInterest)),
    baselineMonths: schedules.reduce((longest, s) => Math.max(longest, s.months), 0),
  };
};

export type PrepayResult = {
  loanId: string;
  /** The extra amount the user is considering. */
  prepayment: Minor;
  /** Months saved on the current schedule. */
  monthsSaved: number;
  /** Interest saved over the life of the loan. */
  interestSaved: Minor;
  /** What the loan costs if nothing changes. */
  baselineInterest: Minor;
  baselineMonths: number;
  /** What it costs after the prepayment, if the EMI stays the same. */
  newInterest: Minor;
  newMonths: number;
  /**
   * True when the prepayment is larger than the balance, so the honest answer is
   * "this closes the loan" rather than a schedule.
   */
  closesLoan: boolean;
  /**
   * The break-even monthly return an investment would need to beat prepaying.
   *
   * This is the only investment-adjacent number in the app, and it is a
   * comparison, not advice: prepaying a 14% loan is equivalent to a guaranteed
   * 14% return, so anything the user might invest in has to beat that to be worth
   * doing instead. The app never says which to choose.
   */
  breakEvenAnnualReturnPercent: number;
};

/**
 * What an extra payment now saves.
 *
 * Two models, and which one is used matters:
 *
 *   - **Reduce tenure, keep the EMI.** The default, because it is what the saving
 *     actually is: the same monthly outflow for fewer months.
 *   - Reducing the EMI instead saves much less interest, and a simulator that
 *     silently used it would overstate the benefit of prepaying by a wide margin.
 *
 * The prepayment is applied to the outstanding balance on day one, before the next
 * instalment, which is how a bank applies it and the most favourable reading. A
 * real foreclosure charge is not modelled; the result says so in the UI.
 */
export const simulatePrepayment = ({
  loan,
  prepayment,
}: {
  loan: LoanInput;
  prepayment: Minor;
}): PrepayResult => {
  const baseline = amortise({
    outstanding: loan.outstanding,
    annualRate: loan.annualRate,
    emi: loan.emi,
  });

  if (prepayment <= 0 || loan.outstanding <= 0) {
    return {
      loanId: loan.id,
      prepayment: 0,
      monthsSaved: 0,
      interestSaved: 0,
      baselineInterest: baseline.totalInterest,
      baselineMonths: baseline.months,
      newInterest: baseline.totalInterest,
      newMonths: baseline.months,
      closesLoan: false,
      breakEvenAnnualReturnPercent: loan.annualRate,
    };
  }

  if (prepayment >= loan.outstanding) {
    return {
      loanId: loan.id,
      prepayment,
      monthsSaved: baseline.months,
      interestSaved: baseline.totalInterest,
      baselineInterest: baseline.totalInterest,
      baselineMonths: baseline.months,
      newInterest: 0,
      newMonths: 0,
      closesLoan: true,
      breakEvenAnnualReturnPercent: loan.annualRate,
    };
  }

  const after = amortise({
    outstanding: sub(loan.outstanding, prepayment),
    annualRate: loan.annualRate,
    emi: loan.emi,
  });

  return {
    loanId: loan.id,
    prepayment,
    monthsSaved: Math.max(0, baseline.months - after.months),
    interestSaved: Math.max(0, sub(baseline.totalInterest, after.totalInterest)),
    baselineInterest: baseline.totalInterest,
    baselineMonths: baseline.months,
    newInterest: after.totalInterest,
    newMonths: after.months,
    closesLoan: false,
    breakEvenAnnualReturnPercent: loan.annualRate,
  };
};

/**
 * The cheapest order to prepay in, with the saving each step buys.
 *
 * Answers "I have 1,00,000 extra this year, where does it do the most". Ranked by
 * rate, because a rupee of prepayment saves `rate` per year on the loan it lands
 * on and the highest rate saves the most. Returns the top loan and its saving,
 * which is the one line the weekly verdict needs.
 */
export const bestPrepaymentTarget = ({
  loans,
  amount,
}: {
  loans: LoanInput[];
  amount: Minor;
}): { loan: LoanInput; saving: PrepayResult } | null => {
  const open = loans.filter((loan) => loan.outstanding > 0 && loan.emi > 0);
  if (open.length === 0 || amount <= 0) return null;

  const ranked = [...open].sort((a, b) => b.annualRate - a.annualRate);
  const target = ranked[0];
  if (!target) return null;

  return {
    loan: target,
    saving: simulatePrepayment({ loan: target, prepayment: amount }),
  };
};

/**
 * How much of a monthly surplus goes to debt versus staying put.
 *
 * Deliberately not an optimiser. It reports the interest the surplus would save
 * if applied to the highest-rate loan, which is arithmetic, and stops there. What
 * to actually do with the money is the user's decision and outside what this app
 * is allowed to advise on.
 */
export const surplusImpact = ({
  loans,
  monthlySurplus,
  months = 12,
}: {
  loans: LoanInput[];
  monthlySurplus: Minor;
  months?: number;
}): { applied: Minor; interestSaved: Minor; targetName: string | null } => {
  const target = bestPrepaymentTarget({ loans, amount: monthlySurplus * months });
  if (!target) return { applied: 0, interestSaved: 0, targetName: null };

  return {
    applied: monthlySurplus * months,
    interestSaved: target.saving.interestSaved,
    targetName: target.loan.name,
  };
};
