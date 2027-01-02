import { z } from 'zod';

/**
 * The cash-flow settings a user can change.
 *
 * Money comes in as a major-unit number from a form and is converted to a decimal
 * string before it reaches the database, because `numeric(15,2)` is exact and a float
 * that has been through JSON is not. The schema validates the value the user typed,
 * not the string the driver stores.
 *
 * Every bound here is a product decision written down once:
 *
 *   - A buffer cannot be negative. Setting it to a negative number would add spending
 *     power the user does not have, which is the one direction a safety setting must
 *     never fail.
 *   - The horizon is capped at a year. Beyond that the forecast is fiction, because
 *     nobody's spending pattern holds for twelve months.
 *   - The warning window is capped at 14 days. A warning three weeks out is not a
 *     warning, it is a horoscope.
 *   - The salary day is 1-31 and nullable, because null means "I have not told you"
 *     and a guess written into the column would be a number nobody confirmed.
 */

export const cashflowSettingsSchema = z.object({
  safetyBuffer: z.coerce
    .number()
    .min(0, 'A safety buffer cannot be negative')
    .max(10_000_000, 'That buffer is larger than this app supports')
    .multipleOf(0.01, 'Max 2 decimal places')
    .optional(),

  lowBalanceThreshold: z.coerce
    .number()
    .min(0, 'The threshold cannot be negative')
    .max(10_000_000, 'That threshold is larger than this app supports')
    .multipleOf(0.01, 'Max 2 decimal places')
    .optional(),

  salaryDay: z.coerce
    .number()
    .int('Salary day must be a whole day of the month')
    .min(1, 'Salary day must be between 1 and 31')
    .max(31, 'Salary day must be between 1 and 31')
    .nullable()
    .optional(),

  forecastHorizonDays: z.coerce
    .number()
    .int()
    .min(7, 'A forecast shorter than a week is not useful')
    .max(365, 'A forecast longer than a year is a guess, not a forecast')
    .optional(),

  bounceWarningDays: z.coerce
    .number()
    .int()
    .min(0, 'The warning window cannot be negative')
    .max(14, 'A warning more than two weeks out is not actionable')
    .optional(),

  notifyInApp: z.boolean().optional(),
  notifyEmail: z.boolean().optional(),
  notifyPush: z.boolean().optional(),
  weeklyVerdictEnabled: z.boolean().optional(),

  verdictLanguage: z.enum(['en', 'ta']).optional(),
});

export type CashflowSettingsInput = z.infer<typeof cashflowSettingsSchema>;

/**
 * The body of a save request.
 *
 * At least one field has to be present. An empty PUT that succeeds is a client that
 * thinks it saved something, and the next screen load would show the old values with
 * no explanation.
 */
export const updateCashflowSettingsSchema = cashflowSettingsSchema.refine(
  (data) => Object.values(data).some((value) => value !== undefined),
  { message: 'Send at least one setting to change' }
);

export type UpdateCashflowSettingsInput = z.infer<typeof updateCashflowSettingsSchema>;
