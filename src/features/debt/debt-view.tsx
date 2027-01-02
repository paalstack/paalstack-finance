'use client';

import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Grid,
  HStack,
  TypographyH2,
  TypographyH3,
  TypographyMuted,
  TypographySmall,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useState, type ChangeEvent } from 'react';

import { EmptyState, LoadingState, PageHeader } from '@/components/ui';
import { useAmortisation, useDebtPlan, usePrepaySimulation } from '@/hooks/queries/use-debt';

import type { PayoffStrategy } from '@/lib/cashflow/debt';

/**
 * The debt plan.
 *
 * Two questions, side by side and in this order:
 *
 *   1. Which loan do I clear first, and what does that order cost me.
 *   2. What does an extra payment now actually save.
 *
 * The second is the one nobody else in this market answers, so it gets its own card
 * rather than a link. It is also the one where the app has to be careful: the output
 * is a comparison against the loan's own rate, and the copy says so. The app never
 * says "prepay instead of investing", because that is investment advice and this is
 * not a licensed adviser.
 */

const formatMoney = (display: string, currency: string): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(display));

export const DebtView = () => {
  const [strategy, setStrategy] = useState<PayoffStrategy>('avalanche');
  const { data, isLoading, isError, error } = useDebtPlan(strategy);

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        title="Debt plan"
        description="Which loan to clear first, and what prepaying saves"
      />

      <Box className="p-6">
        <VStack className="gap-6">
          <HStack className="justify-between">
            <VStack className="gap-0.5">
              <TypographyH2 className="text-lg font-semibold">Payoff order</TypographyH2>
              <TypographyMuted className="text-xs">
                Avalanche costs less. Snowball closes a loan sooner.
              </TypographyMuted>
            </VStack>

            <HStack className="gap-2">
              <Button
                size="sm"
                variant={strategy === 'avalanche' ? 'default' : 'outline'}
                onClick={() => setStrategy('avalanche')}
              >
                Avalanche
              </Button>
              <Button
                size="sm"
                variant={strategy === 'snowball' ? 'default' : 'outline'}
                onClick={() => setStrategy('snowball')}
              >
                Snowball
              </Button>
            </HStack>
          </HStack>

          {isLoading && <LoadingState />}

          {isError && (
            <Alert
              colorVariant="destructive"
              title="Could not load your loans"
              description={error instanceof Error ? error.message : 'Try again in a moment.'}
            />
          )}

          {data && !isLoading && data.order.length === 0 && (
            <EmptyState
              title="No open loans"
              description="Add a loan and its amortisation, payoff order and prepayment saving appear here."
              action={
                <Button asChild>
                  <a href="/loans">Add a loan</a>
                </Button>
              }
            />
          )}

          {data && data.order.length > 0 && (
            <>
              <Grid className="grid-cols-1 gap-4 sm:grid-cols-3">
                <SummaryCard
                  label="Total outstanding"
                  value={formatMoney(data.totalOutstandingDisplay, data.currency)}
                />
                <SummaryCard
                  label="Monthly EMIs"
                  value={formatMoney(data.monthlyOutflowDisplay, data.currency)}
                />
                <SummaryCard
                  label="Interest left to pay"
                  value={formatMoney(data.baselineInterestDisplay, data.currency)}
                  hint={`${data.baselineMonths} months at the current EMI`}
                />
              </Grid>

              <Card header={{ title: 'Clear in this order' }}>
                <Box className="divide-border divide-y">
                  {data.order.map((loan) => (
                    <PayoffRow key={loan.loanId} loan={loan} currency={data.currency} />
                  ))}
                </Box>
              </Card>

              {data.prepaymentExample && (
                <PrepaymentCard
                  example={data.prepaymentExample}
                  currency={data.currency}
                  loanId={data.order[0]?.loanId ?? ''}
                />
              )}
            </>
          )}
        </VStack>
      </Box>
    </Box>
  );
};

const SummaryCard = ({ label, value, hint }: { label: string; value: string; hint?: string }) => (
  <Card contentClassName="gap-1">
    <TypographySmall className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
      {label}
    </TypographySmall>
    <TypographyH3 className="text-xl font-bold tabular-nums">{value}</TypographyH3>
    {hint && <TypographyMuted className="text-xs">{hint}</TypographyMuted>}
  </Card>
);

const PayoffRow = ({
  loan,
  currency,
}: {
  loan: {
    loanId: string;
    name: string;
    annualRate: number;
    outstandingDisplay: string;
    emiDisplay: string;
    rank: number;
    monthsRemaining: number | null;
    totalInterestDisplay: string;
    neverRepaid: boolean;
  };
  currency: string;
}) => {
  const [showSchedule, setShowSchedule] = useState(false);
  const { data: schedule, isLoading } = useAmortisation(showSchedule ? loan.loanId : null);

  return (
    <Box className="py-3">
      <HStack className="justify-between">
        <HStack className="gap-3">
          <Box className="bg-primary/10 text-primary flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-xs font-bold">
            {loan.rank}
          </Box>

          <VStack className="gap-0.5">
            <TypographySmall className="font-medium">{loan.name}</TypographySmall>
            <HStack className="gap-2">
              <TypographyMuted className="text-xs">{loan.annualRate}% a year</TypographyMuted>
              <TypographyMuted className="text-xs">
                {loan.monthsRemaining === null
                  ? 'never repays at this EMI'
                  : `${loan.monthsRemaining} months left`}
              </TypographyMuted>
            </HStack>
          </VStack>
        </HStack>

        <VStack className="items-end gap-0.5">
          <TypographySmall className="font-semibold tabular-nums">
            {formatMoney(loan.outstandingDisplay, currency)}
          </TypographySmall>
          <TypographyMuted className="text-xs tabular-nums">
            EMI {formatMoney(loan.emiDisplay, currency)}
          </TypographyMuted>
        </VStack>
      </HStack>

      {loan.neverRepaid && (
        <Alert
          colorVariant="warning"
          className="mt-2"
          title="This EMI does not cover the interest"
          description="At this rate the balance grows every month and the loan never closes. The number above is the reason to look at it."
        />
      )}

      <HStack className="mt-2 justify-between">
        <TypographyMuted className="text-xs">
          Interest left {formatMoney(loan.totalInterestDisplay, currency)}
        </TypographyMuted>
        <Button size="sm" variant="ghost" onClick={() => setShowSchedule((open) => !open)}>
          {showSchedule ? 'Hide schedule' : 'Show schedule'}
        </Button>
      </HStack>

      {showSchedule && (
        <Box className="mt-2">
          {isLoading && <LoadingState />}
          {schedule && (
            <Box className="max-h-72 overflow-y-auto">
              <table className="w-full text-xs tabular-nums">
                <thead className="text-muted-foreground bg-card sticky top-0">
                  <tr>
                    <th className="py-1 text-left font-medium">#</th>
                    <th className="py-1 text-right font-medium">Interest</th>
                    <th className="py-1 text-right font-medium">Principal</th>
                    <th className="py-1 text-right font-medium">Balance</th>
                  </tr>
                </thead>
                <tbody>
                  {schedule.rows.map((row) => (
                    <tr key={row.period} className="border-border border-t">
                      <td className="py-1">{row.period}</td>
                      <td className="py-1 text-right">
                        {formatMoney(row.interestDisplay, currency)}
                      </td>
                      <td className="py-1 text-right">
                        {formatMoney(row.principalDisplay, currency)}
                      </td>
                      <td className="py-1 text-right">
                        {formatMoney(row.closingBalanceDisplay, currency)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Box>
          )}
        </Box>
      )}
    </Box>
  );
};

const PrepaymentCard = ({
  example,
  currency,
  loanId,
}: {
  example: {
    loanName: string;
    amountDisplay: string;
    interestSavedDisplay: string;
    monthsSaved: number;
    breakEvenAnnualReturnPercent: number;
  };
  currency: string;
  loanId: string;
}) => {
  const [amount, setAmount] = useState(example.amountDisplay);
  const simulate = usePrepaySimulation();

  const run = async () => {
    try {
      await simulate.mutateAsync({ loanId, amount: Number(amount) });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not simulate');
    }
  };

  return (
    <Card
      header={{
        title: 'What an extra payment saves',
        description: `Applied to ${example.loanName}, with the EMI unchanged`,
      }}
    >
      <VStack className="gap-3">
        <HStack className="items-end gap-2">
          <Box className="flex-1">
            <TypographySmall className="mb-1 block font-medium">Extra payment (₹)</TypographySmall>
            <Box
              as="input"
              type="text"
              inputMode="decimal"
              value={amount}
              onChange={(event: ChangeEvent<HTMLInputElement>) => setAmount(event.target.value)}
              className="border-input bg-background text-foreground focus-visible:ring-ring h-9 w-full rounded-md border px-3 text-sm tabular-nums focus-visible:ring-2 focus-visible:outline-none"
            />
          </Box>
          <Button onClick={() => void run()} disabled={simulate.isPending}>
            {simulate.isPending ? 'Working...' : 'Simulate'}
          </Button>
        </HStack>

        {simulate.data && (
          <Box className="bg-muted/40 rounded-md p-3">
            <VStack className="gap-1">
              <TypographySmall className="font-semibold">
                {simulate.data.closesLoan
                  ? 'That closes the loan'
                  : `Saves ${formatMoney(simulate.data.interestSavedDisplay, currency)} in interest`}
              </TypographySmall>

              <TypographyMuted className="text-xs">
                {simulate.data.closesLoan
                  ? 'The loan ends today and no further interest is charged.'
                  : `${simulate.data.monthsSaved} months sooner, with the same EMI.`}
              </TypographyMuted>

              <TypographyMuted className="text-xs">
                Prepaying this loan is equivalent to a guaranteed{' '}
                {simulate.data.breakEvenAnnualReturnPercent}% return. PaalMoney does not tell you
                which to choose, it only does the arithmetic.
              </TypographyMuted>
            </VStack>
          </Box>
        )}

        <TypographyMuted className="text-xs">
          This is the interest calculation only. A lender may charge a foreclosure fee, and that is
          not included.
        </TypographyMuted>

        <Badge variant="outline" className="w-fit text-xs">
          Illustration, not a recommendation
        </Badge>
      </VStack>
    </Card>
  );
};
