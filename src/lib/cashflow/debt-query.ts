import { and, eq } from 'drizzle-orm';

import { readableFamilyIds, readableScope } from '@/lib/api/queries';
import {
  amortise,
  payoffOrder,
  simulatePrepayment,
  type LoanInput,
  type PayoffStrategy,
} from '@/lib/cashflow/debt';
import { toMinor } from '@/lib/cashflow/money';
import { db } from '@/lib/db';
import { loans } from '@/lib/db/schema';

/**
 * The debt plan: payoff order, amortisation, and what a prepayment saves.
 *
 * All three come from one read of the user's loans, because they are three views of
 * the same schedule and computing them separately is how the amortisation table ends
 * up disagreeing with the payoff order about how long a loan has left.
 *
 * `outstanding` falls back to `principal` when the remaining balance is zero but the
 * loan is still active. That combination happens when a user records the loan and
 * never records a payment: the balance is untouched at zero, and treating it as a
 * closed loan would drop it from the plan while the EMI is still leaving the account.
 */

export type DebtPlan = {
  currency: string;
  /** Loans in the order the extra money should go, per the chosen strategy. */
  order: {
    loanId: string;
    name: string;
    annualRate: number;
    outstanding: number;
    outstandingDisplay: string;
    emi: number;
    emiDisplay: string;
    rank: number;
    /** Remaining instalments on the current EMI, or null when it never repays. */
    monthsRemaining: number | null;
    totalInterest: number;
    totalInterestDisplay: string;
    neverRepaid: boolean;
  }[];
  monthlyOutflow: number;
  monthlyOutflowDisplay: string;
  baselineInterest: number;
  baselineInterestDisplay: string;
  baselineMonths: number;
  /** Total outstanding across every open loan. */
  totalOutstanding: number;
  totalOutstandingDisplay: string;
  strategy: PayoffStrategy;
  /** What prepaying one month's surplus into the costliest loan would save. */
  prepaymentExample: {
    loanName: string;
    amount: number;
    amountDisplay: string;
    interestSaved: number;
    interestSavedDisplay: string;
    monthsSaved: number;
    breakEvenAnnualReturnPercent: number;
  } | null;
};

export const toLoanInput = (row: typeof loans.$inferSelect): LoanInput => {
  const remaining = toMinor(row.remainingBalance);
  const principal = toMinor(row.principal);

  return {
    id: row.id,
    name: row.lender,
    principal,
    /**
     * A zero remaining balance on an active loan means "never tracked", not "paid
     * off". Falling back to principal is the conservative reading: it keeps the loan
     * in the plan rather than silently dropping a commitment that is still debited.
     */
    outstanding: remaining > 0 ? remaining : principal,
    annualRate: Number(row.interestRate),
    emi: toMinor(row.emiAmount),
    remainingMonths: row.tenureMonths,
  };
};

const display = (minor: number): string => (minor / 100).toFixed(2);

export const loadDebtPlan = async (
  userId: string,
  { strategy = 'avalanche' }: { strategy?: PayoffStrategy } = {}
): Promise<DebtPlan> => {
  const familyIds = await readableFamilyIds(userId);

  const rows = await db
    .select()
    .from(loans)
    .where(
      and(
        eq(loans.status, 'active'),
        readableScope(loans.userId, loans.familyId, userId, familyIds)
      )
    );

  const inputs = rows.map(toLoanInput);
  const plan = payoffOrder({ loans: inputs, strategy });

  const currency = rows[0]?.currency ?? 'INR';

  const schedules = new Map(
    inputs.map((loan) => [
      loan.id,
      amortise({ outstanding: loan.outstanding, annualRate: loan.annualRate, emi: loan.emi }),
    ])
  );

  const ordered = plan.order.map((entry) => {
    const schedule = schedules.get(entry.loanId);

    return {
      loanId: entry.loanId,
      name: entry.name,
      annualRate: entry.annualRate,
      outstanding: entry.outstanding,
      outstandingDisplay: display(entry.outstanding),
      emi: entry.emi,
      emiDisplay: display(entry.emi),
      rank: entry.rank,
      monthsRemaining: schedule && !schedule.neverRepaid ? schedule.months : null,
      totalInterest: schedule?.totalInterest ?? 0,
      totalInterestDisplay: display(schedule?.totalInterest ?? 0),
      neverRepaid: schedule?.neverRepaid ?? false,
    };
  });

  const totalOutstanding = ordered.reduce((total, entry) => total + entry.outstanding, 0);

  /**
   * The example prepayment is one month of the highest EMI, applied to the costliest
   * loan. It is an illustration of what the simulator does, not advice about what to
   * do, and the UI is expected to present it that way.
   */
  const target = ordered[0];
  const prepaymentExample =
    target && plan.order.length > 0
      ? (() => {
          const loan = inputs.find((input) => input.id === target.loanId);
          if (!loan) return null;

          const amount = loan.emi;
          const saving = simulatePrepayment({ loan, prepayment: amount });

          return {
            loanName: loan.name,
            amount,
            amountDisplay: display(amount),
            interestSaved: saving.interestSaved,
            interestSavedDisplay: display(saving.interestSaved),
            monthsSaved: saving.monthsSaved,
            breakEvenAnnualReturnPercent: saving.breakEvenAnnualReturnPercent,
          };
        })()
      : null;

  return {
    currency,
    order: ordered,
    monthlyOutflow: plan.monthlyOutflow,
    monthlyOutflowDisplay: display(plan.monthlyOutflow),
    baselineInterest: plan.baselineInterest,
    baselineInterestDisplay: display(plan.baselineInterest),
    baselineMonths: plan.baselineMonths,
    totalOutstanding,
    totalOutstandingDisplay: display(totalOutstanding),
    strategy,
    prepaymentExample,
  };
};

/**
 * The amortisation table for one loan.
 *
 * Returns null when the loan is not the caller's, rather than an empty schedule: an
 * empty table looks like a loan with no instalments, which is a different and wrong
 * answer from "that is not your loan".
 */
export const loadAmortisation = async (userId: string, loanId: string) => {
  const familyIds = await readableFamilyIds(userId);

  const [row] = await db
    .select()
    .from(loans)
    .where(
      and(eq(loans.id, loanId), readableScope(loans.userId, loans.familyId, userId, familyIds))
    )
    .limit(1);

  if (!row) return null;

  const loan = toLoanInput(row);
  const schedule = amortise({
    outstanding: loan.outstanding,
    annualRate: loan.annualRate,
    emi: loan.emi,
  });

  return {
    loanId: row.id,
    name: row.lender,
    currency: row.currency,
    annualRate: loan.annualRate,
    emi: loan.emi,
    emiDisplay: display(loan.emi),
    outstanding: loan.outstanding,
    outstandingDisplay: display(loan.outstanding),
    neverRepaid: schedule.neverRepaid,
    months: schedule.months,
    totalInterest: schedule.totalInterest,
    totalInterestDisplay: display(schedule.totalInterest),
    rows: schedule.rows.map((entry) => ({
      period: entry.period,
      openingBalance: entry.openingBalance,
      openingBalanceDisplay: display(entry.openingBalance),
      emi: entry.emi,
      emiDisplay: display(entry.emi),
      interest: entry.interest,
      interestDisplay: display(entry.interest),
      principal: entry.principal,
      principalDisplay: display(entry.principal),
      closingBalance: entry.closingBalance,
      closingBalanceDisplay: display(entry.closingBalance),
    })),
  };
};

/**
 * One loan, for the prepay simulator.
 *
 * Returns null when it is not the caller's, so the route can answer 404 rather than
 * simulate a prepayment on a stranger's debt and report a saving they will never see.
 */
export const loadLoanForSimulation = async (
  userId: string,
  loanId: string
): Promise<(LoanInput & { currency: string }) | null> => {
  const familyIds = await readableFamilyIds(userId);

  const [row] = await db
    .select()
    .from(loans)
    .where(
      and(eq(loans.id, loanId), readableScope(loans.userId, loans.familyId, userId, familyIds))
    )
    .limit(1);

  if (!row) return null;

  return { ...toLoanInput(row), currency: row.currency };
};
