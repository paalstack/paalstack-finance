import { useMutation, useQuery } from '@tanstack/react-query';

import type { PayoffStrategy } from '@/lib/cashflow/debt';
import type { ApiResponse } from '@/types';

export type DebtLoan = {
  loanId: string;
  name: string;
  annualRate: number;
  outstanding: number;
  outstandingDisplay: string;
  emi: number;
  emiDisplay: string;
  rank: number;
  monthsRemaining: number | null;
  totalInterest: number;
  totalInterestDisplay: string;
  neverRepaid: boolean;
};

export type DebtPlan = {
  currency: string;
  order: DebtLoan[];
  monthlyOutflow: number;
  monthlyOutflowDisplay: string;
  baselineInterest: number;
  baselineInterestDisplay: string;
  baselineMonths: number;
  totalOutstanding: number;
  totalOutstandingDisplay: string;
  strategy: PayoffStrategy;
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

export type AmortisationRow = {
  period: number;
  openingBalance: number;
  openingBalanceDisplay: string;
  emi: number;
  emiDisplay: string;
  interest: number;
  interestDisplay: string;
  principal: number;
  principalDisplay: string;
  closingBalance: number;
  closingBalanceDisplay: string;
};

export type AmortisationSchedule = {
  loanId: string;
  name: string;
  currency: string;
  annualRate: number;
  emi: number;
  emiDisplay: string;
  outstanding: number;
  outstandingDisplay: string;
  neverRepaid: boolean;
  months: number;
  totalInterest: number;
  totalInterestDisplay: string;
  rows: AmortisationRow[];
};

export const debtQueryKeys = {
  all: ['debt'] as const,
  plan: (strategy: PayoffStrategy) => [...debtQueryKeys.all, 'plan', strategy] as const,
  schedule: (loanId: string) => [...debtQueryKeys.all, 'schedule', loanId] as const,
};

const getJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url);
  const body = (await response.json()) as ApiResponse<T>;
  if (!body.success) throw new Error(body.error.message);
  return body.data;
};

export const useDebtPlan = (strategy: PayoffStrategy = 'avalanche') =>
  useQuery({
    queryKey: debtQueryKeys.plan(strategy),
    queryFn: () => getJson<DebtPlan>(`/api/cashflow/debt?strategy=${strategy}`),
  });

export const useAmortisation = (loanId: string | null) =>
  useQuery({
    queryKey: debtQueryKeys.schedule(loanId ?? 'none'),
    queryFn: () => getJson<AmortisationSchedule>(`/api/cashflow/debt?loanId=${loanId}`),
    enabled: Boolean(loanId),
  });

/**
 * The prepay simulator, run on the server.
 *
 * A mutation rather than a query because it is an explicit "what if" the user asks
 * for, not a resource that exists. It is deliberately not memoised: two simulations
 * with different amounts are two different questions, and caching them in the query
 * cache would keep a number on screen that the user has since moved on from.
 *
 * The endpoint it calls does not exist yet - see the `simulatePrepayment` note in
 * `lib/cashflow/debt.ts` for why the arithmetic is ready and the route is not.
 */
export const usePrepaySimulation = () =>
  useMutation({
    mutationFn: async ({ loanId, amount }: { loanId: string; amount: number }) => {
      const response = await fetch(`/api/cashflow/debt/prepay`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ loanId, amount }),
      });

      const body = (await response.json()) as ApiResponse<{
        monthsSaved: number;
        interestSaved: number;
        interestSavedDisplay: string;
        closesLoan: boolean;
        breakEvenAnnualReturnPercent: number;
      }>;

      if (!body.success) throw new Error(body.error.message);
      return body.data;
    },
  });
