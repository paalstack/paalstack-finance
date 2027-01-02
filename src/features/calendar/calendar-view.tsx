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
} from '@paalstack/react-ui';
import { useState } from 'react';

import { EmptyState, LoadingState, PageHeader } from '@/components/ui';
import { useCalendarMonth, type CalendarEntry, type CalendarMonth } from '@/hooks/queries';

/**
 * The obligation calendar.
 *
 * Every EMI, card payment, bill, rent and SIP in one month, grouped by kind at the
 * top and listed by date below. The grouping at the top answers "how much of this
 * month is already spoken for"; the list answers "what is on the 15th".
 *
 * A past date is shown greyed rather than hidden. A user who opens the calendar on
 * the 20th wants to see that the EMI went out on the 5th; a calendar that silently
 * drops it looks like the month started on the 20th, and the month's total would then
 * disagree with their bank statement.
 */

const KIND_LABEL: Record<CalendarEntry['kind'], string> = {
  emi: 'EMIs',
  credit_card: 'Card payments',
  rent: 'Rent',
  bill: 'Bills',
  sip: 'SIPs',
  insurance: 'Insurance',
  other: 'Other',
};

const KIND_ORDER: CalendarEntry['kind'][] = [
  'emi',
  'credit_card',
  'rent',
  'bill',
  'sip',
  'insurance',
  'other',
];

const shiftMonth = (month: string, delta: number): string => {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return month;
  const date = new Date(year, monthNumber - 1 + delta, 1);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
};

const monthLabel = (month: string): string => {
  const [year, monthNumber] = month.split('-').map(Number);
  if (!year || !monthNumber) return month;
  return new Date(year, monthNumber - 1, 1).toLocaleDateString('en-IN', {
    month: 'long',
    year: 'numeric',
  });
};

const formatAmount = (minor: number, currency: string): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(minor / 100);

export const CalendarView = () => {
  /** `undefined` means "this month", which is what the API defaults to. */
  const [month, setMonth] = useState<string | undefined>(undefined);
  const { data, isLoading, isError, error } = useCalendarMonth(month);

  const shown = data?.month ?? month ?? '';

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        title="Obligation calendar"
        description="Every EMI, card, bill, rent and SIP in one place"
      />

      <Box className="p-6">
        <VStack className="gap-6">
          <HStack className="justify-between">
            <TypographyH2 className="text-lg font-semibold">
              {shown ? monthLabel(shown) : 'This month'}
            </TypographyH2>

            <HStack className="gap-2">
              <Button
                variant="outline"
                size="sm"
                onClick={() => shown && setMonth(shiftMonth(shown, -1))}
                disabled={!shown}
              >
                Previous
              </Button>
              <Button variant="outline" size="sm" onClick={() => setMonth(undefined)}>
                This month
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => shown && setMonth(shiftMonth(shown, 1))}
                disabled={!shown}
              >
                Next
              </Button>
            </HStack>
          </HStack>

          {isLoading && <LoadingState />}

          {isError && (
            <Alert
              colorVariant="destructive"
              title="Could not load the calendar"
              description={error instanceof Error ? error.message : 'Try again in a moment.'}
            />
          )}

          {data && !isLoading && <CalendarBody data={data} />}
        </VStack>
      </Box>
    </Box>
  );
};

const CalendarBody = ({ data }: { data: CalendarMonth }) => {
  if (data.entries.length === 0) {
    return (
      <EmptyState
        title="Nothing scheduled this month"
        description="Add a recurring transaction, or record a loan, and its due dates appear here."
        action={
          <Button asChild>
            <a href="/transactions">Add a recurring payment</a>
          </Button>
        }
      />
    );
  }

  const currency = data.entries[0]?.currency ?? 'INR';

  return (
    <>
      {/* Totals by kind, so the month's shape is readable before the list. */}
      <Grid className="grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {KIND_ORDER.filter((kind) => (data.totalsByKind[kind] ?? 0) > 0).map((kind) => (
          <Card key={kind} contentClassName="gap-1">
            <TypographySmall className="text-muted-foreground text-xs font-medium tracking-wide uppercase">
              {KIND_LABEL[kind]}
            </TypographySmall>
            <TypographyH3 className="text-lg font-bold tabular-nums">
              {formatAmount(data.totalsByKind[kind] ?? 0, currency)}
            </TypographyH3>
          </Card>
        ))}
      </Grid>

      <Card
        header={{
          title: 'This month',
          description: `${formatAmount(data.remainingTotal, currency)} still to come`,
        }}
      >
        {data.truncated && (
          <Alert
            colorVariant="warning"
            className="mb-3"
            title="Some rows are not shown"
            description="This month has more scheduled rows than the calendar renders at once. The totals include everything."
          />
        )}

        <Box className="divide-border divide-y">
          {data.entries.map((entry) => (
            <EntryRow key={entry.id} entry={entry} currency={currency} />
          ))}
        </Box>
      </Card>
    </>
  );
};

const EntryRow = ({ entry, currency }: { entry: CalendarEntry; currency: string }) => (
  <HStack className={`justify-between py-3 ${entry.isPast ? 'opacity-50' : ''}`}>
    <HStack className="gap-3">
      <Box className="bg-muted flex h-9 w-9 shrink-0 items-center justify-center rounded-md">
        <TypographySmall className="text-xs font-semibold tabular-nums">
          {entry.dueDate.slice(8, 10)}
        </TypographySmall>
      </Box>

      <VStack className="gap-0.5">
        <TypographySmall className="font-medium">{entry.name}</TypographySmall>
        <HStack className="gap-2">
          <TypographyMuted className="text-xs">{KIND_LABEL[entry.kind]}</TypographyMuted>
          {entry.posted && <Badge className="bg-success-soft text-success text-xs">Paid</Badge>}
          {!entry.autoPost && !entry.posted && (
            <Badge variant="outline" className="text-xs">
              Reminder only
            </Badge>
          )}
        </HStack>
      </VStack>
    </HStack>

    <TypographySmall className="font-semibold tabular-nums">
      {formatAmount(entry.amount, entry.currency || currency)}
    </TypographySmall>
  </HStack>
);
