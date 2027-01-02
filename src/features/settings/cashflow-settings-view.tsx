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
  TypographyMuted,
  TypographySmall,
  VStack,
  toast,
} from '@paalstack/react-ui';
import { useState, type ChangeEvent } from 'react';

import { LoadingState, PageHeader } from '@/components/ui';
import {
  useCashflowSettings,
  useRegenerateVerdict,
  useSaveCashflowSettings,
  useWeeklyVerdict,
  type CashflowSettings,
} from '@/hooks/queries';

/**
 * Guardian settings, and this week's verdict.
 *
 * The settings are a plain controlled form rather than a react-hook-form schema, and
 * that is deliberate: there are six fields, none of them depend on each other, and
 * the server already validates every one. A resolver here would duplicate the bounds
 * in a second place, and the two copies would eventually disagree about what a valid
 * salary day is.
 *
 * The verdict sits on this page because it is the output of the settings above it.
 * A user who turns the weekly message off can see, right here, what they are turning
 * off.
 */
const SEVERITY_STYLE: Record<'ok' | 'watch' | 'risk', string> = {
  risk: 'bg-destructive-soft text-destructive text-xs',
  watch: 'bg-warning-soft text-warning text-xs',
  ok: 'bg-success-soft text-success text-xs',
};

export const CashflowSettingsView = () => {
  const { data, isLoading, isError } = useCashflowSettings();

  return (
    <Box className="flex flex-1 flex-col overflow-y-auto">
      <PageHeader
        title="Guardian"
        description="How PaalMoney forecasts your month and when it warns you"
      />

      <Box className="p-6">
        <VStack className="gap-6">
          {isLoading && <LoadingState />}
          {isError && (
            <Alert
              colorVariant="destructive"
              title="Could not load your settings"
              description="Nothing has been changed."
            />
          )}
          {data && (
            <SettingsForm
              key={JSON.stringify([
                data.safetyBufferDisplay,
                data.lowBalanceThresholdDisplay,
                data.salaryDay,
                data.forecastHorizonDays,
                data.bounceWarningDays,
                data.verdictLanguage,
                data.weeklyVerdictEnabled,
                data.notifyEmail,
              ])}
              settings={data}
            />
          )}
          <VerdictCard />
        </VStack>
      </Box>
    </Box>
  );
};

/**
 * The form.
 *
 * State is seeded from the server once, in an effect keyed on the loaded values. It
 * is not derived from `data` on every render, because a controlled input that
 * overwrites what the user is typing with the last server response is the classic way
 * to make a form feel broken.
 */
const SettingsForm = ({ settings }: { settings: CashflowSettings }) => {
  const { mutateAsync, isPending } = useSaveCashflowSettings();

  /**
   * Seeded from props once, and remounted by the caller when the server's values
   * actually change.
   *
   * The obvious alternative - a `useEffect` that copies `settings` into state on every
   * change - was the first version and it was wrong twice. It fired a cascading render
   * on mount, and it overwrote whatever the user was typing whenever a background
   * refetch landed. A keyed remount does the same job without either problem, and the
   * key only changes when a seeded field changes, so typing survives a refetch that
   * returns the same numbers.
   */
  const [safetyBuffer, setSafetyBuffer] = useState(settings.safetyBufferDisplay);
  const [lowThreshold, setLowThreshold] = useState(settings.lowBalanceThresholdDisplay);
  const [salaryDay, setSalaryDay] = useState(settings.salaryDay?.toString() ?? '');
  const [horizon, setHorizon] = useState(String(settings.forecastHorizonDays));
  const [warningDays, setWarningDays] = useState(String(settings.bounceWarningDays));
  const [language, setLanguage] = useState<'en' | 'ta'>(
    settings.verdictLanguage === 'ta' ? 'ta' : 'en'
  );
  const [weeklyVerdict, setWeeklyVerdict] = useState(settings.weeklyVerdictEnabled);
  const [notifyEmail, setNotifyEmail] = useState(settings.notifyEmail);

  const save = async () => {
    try {
      await mutateAsync({
        safetyBuffer: Number(safetyBuffer || 0),
        lowBalanceThreshold: Number(lowThreshold || 0),
        salaryDay: salaryDay === '' ? null : Number(salaryDay),
        forecastHorizonDays: Number(horizon),
        bounceWarningDays: Number(warningDays),
        verdictLanguage: language,
        weeklyVerdictEnabled: weeklyVerdict,
        notifyEmail,
      });

      toast.success('Settings saved');
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Could not save');
    }
  };

  return (
    <Card
      header={{
        title: 'Forecast settings',
        description: 'These change the numbers on your home screen',
      }}
    >
      <Grid className="grid-cols-1 gap-4 sm:grid-cols-2">
        <Field
          label="Safety buffer (₹)"
          hint="Money you never want counted as spendable"
          value={safetyBuffer}
          onChange={setSafetyBuffer}
          inputMode="decimal"
        />

        <Field
          label="Low balance warning at (₹)"
          hint="Warn when the projected balance drops below this. 0 means warn only below zero."
          value={lowThreshold}
          onChange={setLowThreshold}
          inputMode="decimal"
        />

        <Field
          label="Salary day"
          hint="Day of the month your salary lands. Leave blank if you are not sure."
          value={salaryDay}
          onChange={setSalaryDay}
          inputMode="numeric"
        />

        <Field
          label="Forecast ahead (days)"
          hint="Between 7 and 365"
          value={horizon}
          onChange={setHorizon}
          inputMode="numeric"
        />

        <Field
          label="Warn me before a debit (days)"
          hint="Between 0 and 14. The product default is 3."
          value={warningDays}
          onChange={setWarningDays}
          inputMode="numeric"
        />

        <Box>
          <TypographySmall className="mb-1 block font-medium">
            Weekly verdict language
          </TypographySmall>
          <HStack className="gap-2">
            <Button
              size="sm"
              variant={language === 'en' ? 'default' : 'outline'}
              onClick={() => setLanguage('en')}
            >
              English
            </Button>
            <Button
              size="sm"
              variant={language === 'ta' ? 'default' : 'outline'}
              onClick={() => setLanguage('ta')}
            >
              தமிழ்
            </Button>
          </HStack>
        </Box>
      </Grid>

      <VStack className="mt-4 gap-2">
        <ToggleRow
          label="Send the weekly verdict"
          hint="One short message a week about your money, in your language"
          checked={weeklyVerdict}
          onChange={setWeeklyVerdict}
        />
        <ToggleRow
          label="Email me about risk"
          hint="An email when a debit is projected to bounce"
          checked={notifyEmail}
          onChange={setNotifyEmail}
        />
      </VStack>

      <HStack className="mt-4 justify-end">
        <Button onClick={() => void save()} disabled={isPending}>
          {isPending ? 'Saving...' : 'Save settings'}
        </Button>
      </HStack>
    </Card>
  );
};

const Field = ({
  label,
  hint,
  value,
  onChange,
  inputMode,
}: {
  label: string;
  hint: string;
  value: string;
  onChange: (value: string) => void;
  inputMode: 'numeric' | 'decimal';
}) => (
  <Box>
    <TypographySmall className="mb-1 block font-medium">{label}</TypographySmall>
    <Box
      as="input"
      type="text"
      inputMode={inputMode}
      value={value}
      onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)}
      className="border-input bg-background text-foreground focus-visible:ring-ring h-9 w-full rounded-md border px-3 text-sm tabular-nums focus-visible:ring-2 focus-visible:outline-none"
    />
    <TypographyMuted className="mt-1 text-xs">{hint}</TypographyMuted>
  </Box>
);

const ToggleRow = ({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (value: boolean) => void;
}) => (
  <HStack className="border-border justify-between rounded-md border p-3">
    <VStack className="gap-0.5">
      <TypographySmall className="font-medium">{label}</TypographySmall>
      <TypographyMuted className="text-xs">{hint}</TypographyMuted>
    </VStack>
    <Button
      size="sm"
      variant={checked ? 'default' : 'outline'}
      onClick={() => onChange(!checked)}
      aria-pressed={checked}
    >
      {checked ? 'On' : 'Off'}
    </Button>
  </HStack>
);

/**
 * This week's verdict.
 *
 * The `generatedBy` badge is shown on purpose. A verdict written by the model and one
 * written from the ledger alone are both real verdicts, but they are not the same
 * thing, and a user who is told which one they have can calibrate how much prose to
 * expect. It also makes the guardrail's behaviour visible rather than a hidden
 * internal.
 */
const VerdictCard = () => {
  const { data, isLoading, isError, error } = useWeeklyVerdict();
  const regenerate = useRegenerateVerdict();

  const regenerateNow = async () => {
    try {
      await regenerate.mutateAsync();
      toast.success('Verdict regenerated');
    } catch (regenerateError) {
      toast.error(
        regenerateError instanceof Error ? regenerateError.message : 'Could not regenerate'
      );
    }
  };

  return (
    <Card
      header={{ title: 'This week', description: 'Written from your ledger, not guessed' }}
      action={
        <Button
          size="sm"
          variant="outline"
          onClick={() => void regenerateNow()}
          disabled={regenerate.isPending}
        >
          {regenerate.isPending ? 'Writing...' : 'Regenerate'}
        </Button>
      }
    >
      {isLoading && <LoadingState />}

      {isError && (
        <TypographyMuted className="text-sm">
          {error instanceof Error
            ? error.message
            : 'No verdict yet. Add an account and it will be written.'}
        </TypographyMuted>
      )}

      {data && (
        <VStack className="gap-2">
          <HStack className="justify-between">
            <TypographyH2 className="text-lg font-semibold">{data.headline}</TypographyH2>
            <Badge className={SEVERITY_STYLE[data.severity]}>{data.severity}</Badge>
          </HStack>

          <TypographyMuted className="text-sm leading-relaxed">{data.body}</TypographyMuted>

          {data.nextAction && (
            <TypographySmall className="font-medium">{data.nextAction}</TypographySmall>
          )}

          <HStack className="text-muted-foreground gap-2 text-xs">
            <TypographyMuted className="text-xs">Week of {data.weekStart}</TypographyMuted>
            <TypographyMuted className="text-xs">
              · {data.generatedBy === 'model' ? 'AI written' : 'Written from your numbers'}
            </TypographyMuted>
          </HStack>
        </VStack>
      )}
    </Card>
  );
};

export type { CashflowSettings };
