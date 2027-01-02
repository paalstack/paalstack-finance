import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import type { ApiResponse } from '@/types';

/**
 * Client hooks for the cash-flow endpoints.
 *
 * These fetch the app's own API rather than querying Supabase directly, unlike the
 * older hooks in this folder. That is deliberate: the home summary and the calendar
 * are computed on the server from several tables, and a browser cannot reproduce
 * that arithmetic without shipping the forecast engine and every row it needs. The
 * endpoints exist so the browser gets the four numbers instead of the ledger.
 */

export type HomeDebit = {
  id: string;
  name: string;
  kind: 'emi' | 'credit_card' | 'rent' | 'bill' | 'sip' | 'insurance' | 'other';
  amount: string;
  currency: string;
  dueDate: string;
  daysUntil: number;
  risk: 'confirmed' | 'likely' | 'tight' | 'covered';
  shortfall: string | null;
};

export type HomeAction = {
  id: string;
  urgency: 'now' | 'today' | 'this_week' | 'none';
  title: string;
  detail: string;
  href: string | null;
  cta: string | null;
  costIfIgnored: number | null;
  costIfIgnoredDisplay: string | null;
};

export type HomeSummary = {
  today: string;
  currency: string;
  safeToSpend: string;
  safeToSpendDisplay: string;
  safeToSpendSentence: string;
  daysUntilSalary: number | null;
  nextSalaryDate: string | null;
  nextDebit: HomeDebit | null;
  projectedLow: string;
  projectedLowDisplay: string;
  projectedLowDate: string;
  projectedLowConfidence: 'certain' | 'estimated';
  shortfallDate: string | null;
  fundingNeeded: string;
  fundingNeededDisplay: string;
  totalBalance: string;
  totalBalanceDisplay: string;
  committedUntilSalary: string;
  committedUntilSalaryDisplay: string;
  safetyBuffer: string;
  safetyBufferDisplay: string;
  action: HomeAction;
  atRiskCount: number;
  coveredCount: number;
  isEmpty: boolean;
  forecast: {
    from: string;
    to: string;
    points: { date: string; balance: string; obligations: number }[];
  };
};

export type CalendarEntry = {
  id: string;
  kind: 'emi' | 'credit_card' | 'rent' | 'bill' | 'sip' | 'insurance' | 'other';
  name: string;
  amount: number;
  currency: string;
  dueDate: string;
  accountId: string | null;
  source: 'recurring' | 'loan' | 'import';
  sourceId: string;
  autoPost: boolean;
  daysUntil: number;
  isPast: boolean;
  posted: boolean;
};

export type CalendarMonth = {
  month: string;
  from: string;
  to: string;
  entries: CalendarEntry[];
  totalsByKind: Record<CalendarEntry['kind'], number>;
  total: number;
  remainingTotal: number;
  truncated: boolean;
};

export type CashflowSettings = {
  safetyBuffer: number;
  safetyBufferDisplay: string;
  lowBalanceThreshold: number;
  lowBalanceThresholdDisplay: string;
  salaryDay: number | null;
  forecastHorizonDays: number;
  bounceWarningDays: number;
  notifyInApp: boolean;
  notifyEmail: boolean;
  notifyPush: boolean;
  weeklyVerdictEnabled: boolean;
  verdictLanguage: string;
};

export type WeeklyVerdict = {
  weekStart: string;
  language: string;
  headline: string;
  body: string;
  nextAction: string | null;
  severity: 'ok' | 'watch' | 'risk';
  generatedBy: 'model' | 'deterministic';
  rejection: string | null;
  facts: Record<string, unknown> | null;
  createdAt: string;
};

export const cashflowQueryKeys = {
  all: ['cashflow'] as const,
  home: () => [...cashflowQueryKeys.all, 'home'] as const,
  calendar: (month: string) => [...cashflowQueryKeys.all, 'calendar', month] as const,
  settings: () => [...cashflowQueryKeys.all, 'settings'] as const,
  verdict: () => [...cashflowQueryKeys.all, 'verdict'] as const,
};

const getJson = async <T>(url: string): Promise<T> => {
  const response = await fetch(url);
  const body = (await response.json()) as ApiResponse<T>;
  if (!body.success) throw new Error(body.error.message);
  return body.data;
};

export const useCashflowHome = () =>
  useQuery({
    queryKey: cashflowQueryKeys.home(),
    queryFn: () => getJson<HomeSummary>('/api/cashflow/home'),
  });

export const useCalendarMonth = (month?: string) =>
  useQuery({
    queryKey: cashflowQueryKeys.calendar(month ?? 'current'),
    queryFn: () =>
      getJson<CalendarMonth>(
        month ? `/api/cashflow/calendar?month=${month}` : '/api/cashflow/calendar'
      ),
  });

export const useCashflowSettings = () =>
  useQuery({
    queryKey: cashflowQueryKeys.settings(),
    queryFn: () => getJson<CashflowSettings>('/api/cashflow/settings'),
  });

export const useWeeklyVerdict = () =>
  useQuery({
    queryKey: cashflowQueryKeys.verdict(),
    queryFn: () => getJson<WeeklyVerdict>('/api/cashflow/verdict'),
    /** A verdict is per week; refetching it on every mount is a wasted model call. */
    staleTime: 30 * 60 * 1000,
    retry: false,
  });

/**
 * Saves settings and invalidates everything the change affects.
 *
 * The home summary and the verdict both read the buffer, the salary day and the
 * horizon, so leaving them cached would show the user a forecast built from the
 * settings they just replaced.
 */
export const useSaveCashflowSettings = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (
      input: Partial<Omit<CashflowSettings, 'safetyBufferDisplay' | 'lowBalanceThresholdDisplay'>>
    ) => {
      const response = await fetch('/api/cashflow/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });

      const body = (await response.json()) as ApiResponse<unknown>;
      if (!body.success) throw new Error(body.error.message);
      return body.data;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: cashflowQueryKeys.all });
    },
  });
};

/** Forces a fresh verdict, for the settings screen's regenerate button. */
export const useRegenerateVerdict = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () => getJson<WeeklyVerdict>('/api/cashflow/verdict?regenerate=true'),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: cashflowQueryKeys.verdict() });
    },
  });
};
