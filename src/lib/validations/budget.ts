import { z } from 'zod';

export const budgetPeriodValues = ['weekly', 'monthly', 'quarterly', 'yearly', 'custom'] as const;

/**
 * Unrefined fields, so `updateBudgetSchema` can be derived with `.partial()`.
 * Zod 4 throws on `.partial()` when the source object carries a refinement.
 */
const budgetFields = z.object({
  categoryId: z.string().uuid('Invalid category').optional(),
  familyId: z.string().uuid('Invalid family').optional(),
  name: z.string().min(1, 'Budget name is required').max(100),
  amount: z.coerce.number().positive('Budget amount must be positive'),
  currency: z.string().length(3).default('INR'),
  period: z.enum(budgetPeriodValues).default('monthly'),
  startDate: z.string().datetime({ offset: true }),
  endDate: z.string().datetime({ offset: true }).optional(),
  rollover: z.boolean().default(false),
  alertThreshold: z.coerce.number().min(0).max(100).default(80),
  notes: z.string().max(500).optional(),
});

const CUSTOM_PERIOD_MESSAGE = 'End date required for custom period';

export const createBudgetSchema = budgetFields.refine(
  (data) => data.period !== 'custom' || !!data.endDate,
  { message: CUSTOM_PERIOD_MESSAGE, path: ['endDate'] }
);

export const updateBudgetSchema = budgetFields
  .partial()
  .extend({ id: z.string().uuid() })
  // Only enforce the custom-period rule when the caller is actually setting
  // the period to custom; a partial edit that omits `period` is fine.
  .refine((data) => data.period !== 'custom' || data.endDate !== undefined, {
    message: CUSTOM_PERIOD_MESSAGE,
    path: ['endDate'],
  });

export type CreateBudgetInput = z.infer<typeof createBudgetSchema>;
export type UpdateBudgetInput = z.infer<typeof updateBudgetSchema>;
