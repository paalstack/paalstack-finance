import { z } from 'zod';

export const recurringFrequencyValues = [
  'daily',
  'weekly',
  'biweekly',
  'monthly',
  'yearly',
] as const;

/**
 * Unrefined fields, so `updateRecurringTransactionSchema` can be derived with
 * `.partial()`. Zod 4 throws on `.partial()` when the source object carries a
 * refinement, and that throw happens at module evaluation — importing this
 * file took the whole page down.
 */
const recurringFields = z.object({
  accountId: z.string().uuid('Invalid account'),
  categoryId: z.string().uuid('Invalid category').optional(),
  toAccountId: z.string().uuid('Invalid destination account').optional(),
  type: z.enum(['income', 'expense', 'transfer'] as const),
  amount: z.coerce
    .number()
    .positive('Amount must be positive')
    .multipleOf(0.01, 'Max 2 decimal places'),
  currency: z.string().length(3).default('INR'),
  notes: z.string().max(1000).optional(),
  frequency: z.enum(recurringFrequencyValues).default('monthly'),
  startDate: z.string().date('Invalid start date'),
  endDate: z.string().date('Invalid end date').optional(),
  autoPost: z.boolean().default(true),
});

const TRANSFER_MESSAGE = 'Transfer requires a different destination account';

export const createRecurringTransactionSchema = recurringFields.refine(
  (data) => data.type !== 'transfer' || (!!data.toAccountId && data.toAccountId !== data.accountId),
  { message: TRANSFER_MESSAGE, path: ['toAccountId'] }
);

export const updateRecurringTransactionSchema = recurringFields
  .partial()
  .extend({
    id: z.string().uuid(),
    isActive: z.boolean().optional(),
  })
  // Only fires when the caller supplies both sides of a transfer together.
  .refine(
    (data) =>
      data.type !== 'transfer' ||
      data.accountId === undefined ||
      data.toAccountId === undefined ||
      data.toAccountId !== data.accountId,
    { message: TRANSFER_MESSAGE, path: ['toAccountId'] }
  );

export type CreateRecurringTransactionInput = z.infer<typeof createRecurringTransactionSchema>;
export type UpdateRecurringTransactionInput = z.infer<typeof updateRecurringTransactionSchema>;
export type RecurringFrequencyValue = (typeof recurringFrequencyValues)[number];
