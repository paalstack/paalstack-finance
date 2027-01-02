'use client';

import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Grid,
  HStack,
  Progress,
  TypographyH1,
  TypographyH2,
  TypographyH3,
  TypographyLead,
  TypographyMuted,
  TypographySmall,
  VStack,
} from '@paalstack/react-ui';
import Link from 'next/link';

import { EmptyState, LoadingState } from '@/components/ui';
import { useCashflowHome, type HomeDebit, type HomeSummary } from '@/hooks/queries';

/**
 * The home screen: what is safe to spend, what is next, how low it gets, and the one
 * thing to do.
 *
 * The order on the page is the order of the questions the user has, and it is fixed:
 *
 *   1. Can I spend today, and how much. The headline, in the largest type on the
 *      page, because it is the reason they opened the app.
 *   2. What leaves the account next, and is it safe.
 *   3. How low does the balance get before salary, and on what day.
 *   4. What to do about it.
 *
 * Charts are below all four. A user who is about to bounce an EMI does not need a
 * six-month trend first, and putting it there is how a guardian app turns back into
 * a dashboard.
 *
 * Every number on this screen comes from one API response, computed by the server
 * from the ledger. The component formats and arranges; it never calculates. That is
 * the line that keeps the screen and the forecast from disagreeing.
 */

const KIND_LABEL: Record<HomeDebit['kind'], string> = {
  emi: 'EMI',
  credit_card: 'Card payment',
  rent: 'Rent',
  bill: 'Bill',
  sip: 'SIP',
  insurance: 'Insurance',
  other: 'Payment',
};

const whenLabel = (daysUntil: number): string => {
  if (daysUntil < 0) return 'overdue';
  if (daysUntil === 0) return 'today';
  if (daysUntil === 1) return 'tomorrow';
  return `in ${daysUntil} days`;
};

const RISK_STYLE: Record<HomeDebit['risk'], { className: string; label: string }> = {
  confirmed: { className: 'bg-destructive-soft text-destructive', label: 'Will bounce' },
  likely: { className: 'bg-warning-soft text-warning', label: 'At risk' },
  tight: { className: 'bg-warning-soft text-warning', label: 'Tight' },
  covered: { className: 'bg-success-soft text-success', label: 'Covered' },
};

const URGENCY_STYLE: Record<HomeSummary['action']['urgency'], string> = {
  now: 'border-destructive/50 bg-destructive-soft',
  today: 'border-warning/50 bg-warning-soft',
  this_week: 'border-border bg-muted/40',
  none: 'border-border bg-card',
};

export const HomeView = () => {
  const { data, isLoading, isError, error } = useCashflowHome();

  if (isLoading) {
    return (
      <Box className="flex flex-1 flex-col overflow-y-auto">
        <Box className="p-6">
          <LoadingState />
        </Box>
      </Box>
    );
  }

  /**
   * An error is shown as an error, never as a zero.
   *
   * The one thing this screen must not do is render `₹0` because the request failed:
   * that reads as "you have no money", which is the most alarming thing an app like
   * this can say, and it would be a lie.
   */
  if (isError || !data) {
    return (
      <Box className="flex flex-1 flex-col overflow-y-auto">
        <Box className="p-6">
          <Alert
            colorVariant="destructive"
            title="Could not load your forecast"
            description={
              error instanceof Error
                ? `${error.message} Nothing has been changed. Try again in a moment.`
                : 'Nothing has been changed. Try again in a moment.'
            }
          />
        </Box>
      </Box>
    );
  }

  if (data.isEmpty) {
    return (
      <Box className="flex flex-1 flex-col overflow-y-auto">
        <Box className="p-6">
          <EmptyState
            title="Add an account to start the forecast"
            description="PaalMoney needs at least one account with a balance before it can tell you what is safe to spend."
            action={
              <Button asChild>
                <Link href="/accounts">Add an account</Link>
              </Button>
            }
          />
        </Box>
      </Box>
    );
  }

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <Box className="p-6">
        <VStack className="gap-6">
          <SafeToSpendHero data={data} />
          <NextActionCard action={data.action} />
          <Grid className="grid-cols-1 gap-4 lg:grid-cols-3">
            <NextDebitCard debit={data.nextDebit} currency={data.currency} />
            <ProjectedLowCard data={data} />
            <CommitmentCard data={data} />
          </Grid>
          <ForecastStrip data={data} />
        </VStack>
      </Box>
    </Box>
  );
};

/**
 * The headline.
 *
 * The number is large and the sentence under it explains what the number means,
 * because "₹1,428" on its own is a figure with no unit of time. The sentence is
 * generated on the server from the same forecast, so the two cannot drift.
 */
const SafeToSpendHero = ({ data }: { data: HomeSummary }) => {
  const nothingLeft = Number(data.safeToSpend) <= 0;

  return (
    <Card
      className={nothingLeft ? 'border-destructive/40 bg-destructive-soft' : 'bg-card'}
      contentClassName="gap-2"
    >
      <TypographySmall className="text-muted-foreground font-medium tracking-wide uppercase">
        Safe to spend today
      </TypographySmall>

      <TypographyH1
        className={`text-4xl font-bold tabular-nums ${nothingLeft ? 'text-destructive' : 'text-foreground'}`}
      >
        {nothingLeft ? 'Nothing' : `₹${Number(data.safeToSpendDisplay).toLocaleString('en-IN')}`}
      </TypographyH1>

      <TypographyLead className="text-muted-foreground text-sm">
        {data.safeToSpendSentence}
      </TypographyLead>

      {data.shortfallDate && (
        <TypographySmall className="text-destructive font-medium">
          The balance goes under on {data.shortfallDate}.
        </TypographySmall>
      )}
    </Card>
  );
};

/**
 * The one action.
 *
 * Rendered even when the action is "nothing needs you", because reassurance with the
 * next debit named in it is a result, not an empty state. A card that vanishes when
 * things are fine teaches the user that the absence of a card means something is
 * wrong.
 */
const NextActionCard = ({ action }: { action: HomeSummary['action'] }) => (
  <Box className={`rounded-lg border p-4 ${URGENCY_STYLE[action.urgency]}`}>
    <HStack className="items-start justify-between gap-3">
      <VStack className="gap-1">
        <TypographyH3 className="text-base font-semibold">{action.title}</TypographyH3>
        {action.detail && (
          <TypographySmall className="text-muted-foreground">{action.detail}</TypographySmall>
        )}
      </VStack>
      {action.href && action.cta && (
        <Button asChild variant={action.urgency === 'none' ? 'outline' : 'default'} size="sm">
          <Link href={action.href}>{action.cta}</Link>
        </Button>
      )}
    </HStack>
  </Box>
);

const NextDebitCard = ({ debit, currency }: { debit: HomeDebit | null; currency: string }) => {
  if (!debit) {
    return (
      <Card header={{ title: 'Next debit' }}>
        <TypographyMuted className="text-sm">
          Nothing is scheduled. Add an EMI, a bill or a rent to see it here.
        </TypographyMuted>
      </Card>
    );
  }

  const style = RISK_STYLE[debit.risk];

  return (
    <Card header={{ title: 'Next debit' }} contentClassName="gap-2">
      <HStack className="justify-between">
        <TypographyH2 className="text-lg font-semibold">{debit.name}</TypographyH2>
        <Badge className={`text-xs ${style.className}`}>{style.label}</Badge>
      </HStack>

      <TypographyH3 className="text-2xl font-bold tabular-nums">
        {formatAmount(debit.amount, debit.currency || currency)}
      </TypographyH3>

      <TypographySmall className="text-muted-foreground">
        {KIND_LABEL[debit.kind]} · {debit.dueDate} · {whenLabel(debit.daysUntil)}
      </TypographySmall>

      {debit.shortfall && Number(debit.shortfall) > 0 && (
        <TypographySmall className="text-destructive font-medium">
          {formatAmount(debit.shortfall, debit.currency || currency)} short
        </TypographySmall>
      )}
    </Card>
  );
};

const ProjectedLowCard = ({ data }: { data: HomeSummary }) => {
  const low = Number(data.projectedLow);

  return (
    <Card header={{ title: 'Projected low' }} contentClassName="gap-2">
      <TypographyH3
        className={`text-2xl font-bold tabular-nums ${low < 0 ? 'text-destructive' : 'text-foreground'}`}
      >
        {formatAmount(data.projectedLow, data.currency)}
      </TypographyH3>

      <TypographySmall className="text-muted-foreground">
        on {data.projectedLowDate}
      </TypographySmall>

      {/*
        The confidence is shown, not hidden. A low that depends on an assumed daily
        spend is an estimate, and the user is entitled to know which one they are
        looking at before they act on it.
      */}
      <Badge variant="outline" className="w-fit text-xs">
        {data.projectedLowConfidence === 'certain' ? 'Scheduled only' : 'Includes usual spending'}
      </Badge>

      {data.daysUntilSalary !== null && (
        <TypographySmall className="text-muted-foreground">
          Salary {data.daysUntilSalary === 0 ? 'today' : `in ${data.daysUntilSalary} days`}
        </TypographySmall>
      )}
    </Card>
  );
};

/**
 * The colour of the commitment bar.
 *
 * Thresholds as a function rather than a nested ternary, so the two lines are stated
 * once and a reader can see them side by side. The bar is a warning at 70% and a
 * danger at 90%, which is where a month stops being comfortable and then stops being
 * survivable.
 */
const commitmentVariant = (percent: number): 'success' | 'warning' | 'danger' => {
  if (percent >= 90) return 'danger';
  if (percent >= 70) return 'warning';
  return 'success';
};

const CommitmentCard = ({ data }: { data: HomeSummary }) => {
  const committed = Number(data.committedUntilSalary);
  const balance = Number(data.totalBalance);
  const percent = balance > 0 ? Math.min(100, Math.round((committed / balance) * 100)) : 100;

  return (
    <Card header={{ title: 'Committed until salary' }} contentClassName="gap-2">
      <TypographyH3 className="text-2xl font-bold tabular-nums">
        {formatAmount(data.committedUntilSalary, data.currency)}
      </TypographyH3>

      <Progress value={percent} variant={commitmentVariant(percent)} />

      <TypographySmall className="text-muted-foreground">
        {percent}% of your {formatAmount(data.totalBalance, data.currency)} balance
      </TypographySmall>

      {Number(data.safetyBuffer) > 0 && (
        <TypographySmall className="text-muted-foreground">
          Holding back {formatAmount(data.safetyBuffer, data.currency)}
        </TypographySmall>
      )}
    </Card>
  );
};

/**
 * The daily forecast, as a row of bars.
 *
 * A bar per day rather than a line chart: the question is "does it dip below zero",
 * and a bar that goes under the axis answers it at a glance. A line smooths over the
 * single day a debit lands, which is the day that matters.
 *
 * Rendered as plain divs with heights rather than a charting library, because this
 * needs no tooltip, no legend and no interaction, and Recharts would add 60 KB to the
 * home screen's bundle to draw thirty rectangles.
 */
const ForecastStrip = ({ data }: { data: HomeSummary }) => {
  const points = data.forecast.points;
  if (points.length === 0) return null;

  const balances = points.map((point) => Number(point.balance));
  const max = Math.max(...balances, 1);
  const min = Math.min(...balances, 0);
  const span = max - min || 1;

  return (
    <Card
      header={{
        title: 'Balance to salary',
        description: `${data.forecast.from} to ${data.forecast.to}`,
      }}
    >
      <Box className="flex h-28 items-end gap-0.5">
        {points.map((point) => {
          const value = Number(point.balance);
          const height = Math.max(2, Math.round(((value - min) / span) * 100));
          const negative = value < 0;

          return (
            <Box
              key={point.date}
              className={`flex-1 rounded-sm ${negative ? 'bg-destructive' : 'bg-primary/60'} ${
                point.obligations > 0 ? 'ring-primary/40 ring-1' : ''
              }`}
              style={{ height: `${height}%` }}
              title={`${point.date}: ${formatAmount(point.balance, data.currency)}${
                point.obligations > 0 ? ` · ${point.obligations} debit(s)` : ''
              }`}
            />
          );
        })}
      </Box>

      <HStack className="text-muted-foreground mt-2 justify-between text-xs">
        <TypographyMuted className="text-xs">{data.forecast.from}</TypographyMuted>
        <TypographyMuted className="text-xs">
          low {formatAmount(data.projectedLow, data.currency)}
        </TypographyMuted>
        <TypographyMuted className="text-xs">{data.forecast.to}</TypographyMuted>
      </HStack>
    </Card>
  );
};

/**
 * Formats a paise string from the API.
 *
 * The API sends minor units as strings so a client cannot lose exactness; this is the
 * one place they become a display figure, and it divides once.
 */
const formatAmount = (minor: string, currency: string): string =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency,
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(Number(minor) / 100);
