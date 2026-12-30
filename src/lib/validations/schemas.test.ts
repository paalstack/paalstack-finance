import { describe, expect, it } from 'vitest';

import { createBudgetSchema, updateBudgetSchema } from './budget';
import { createLoanSchema, updateLoanSchema } from './loan';
import {
  createRecurringTransactionSchema,
  updateRecurringTransactionSchema,
} from './recurring-transaction';
import { createTransactionSchema, updateTransactionSchema } from './transaction';

/**
 * Zod 4 throws ".partial() cannot be used on object schemas containing
 * refinements". That throw happens at module evaluation, so a schema file that
 * derives an update schema from a refined create schema crashes every page
 * that imports it — which is exactly what happened to /transactions and
 * /budgets in production while `pnpm build` stayed green.
 *
 * These assertions are deliberately about *importing and deriving* rather than
 * about validation behaviour: the failure mode is a module-level throw, not a
 * rejected input.
 */

const validTransaction = {
  accountId: '11111111-1111-4111-8111-111111111111',
  type: 'expense' as const,
  amount: 500,
  date: '2026-12-30',
};

const validBudget = {
  name: 'Groceries',
  amount: 5000,
  startDate: '2026-12-01T00:00:00+05:30',
};

const validRecurring = {
  accountId: '11111111-1111-4111-8111-111111111111',
  type: 'expense' as const,
  amount: 250,
  startDate: '2026-12-01',
};

describe('update schemas are derivable (Zod 4 .partial() on refined objects)', () => {
  it('derives and parses a partial transaction update', () => {
    expect(updateTransactionSchema.safeParse({ id: validTransaction.accountId }).success).toBe(
      true
    );
    expect(
      updateTransactionSchema.safeParse({ id: validTransaction.accountId, amount: 99 }).success
    ).toBe(true);
  });

  it('derives and parses a partial budget update', () => {
    expect(updateBudgetSchema.safeParse({ id: validTransaction.accountId }).success).toBe(true);
    expect(
      updateBudgetSchema.safeParse({ id: validTransaction.accountId, name: 'Food' }).success
    ).toBe(true);
  });

  it('derives and parses a partial recurring update', () => {
    expect(
      updateRecurringTransactionSchema.safeParse({ id: validTransaction.accountId }).success
    ).toBe(true);
  });

  it('derives and parses a partial loan update', () => {
    expect(updateLoanSchema.safeParse({ id: validTransaction.accountId }).success).toBe(true);
  });
});

describe('create schemas still enforce their cross-field rules', () => {
  it('accepts a valid expense', () => {
    expect(createTransactionSchema.safeParse(validTransaction).success).toBe(true);
  });

  it('rejects a transfer to the same account', () => {
    const result = createTransactionSchema.safeParse({
      ...validTransaction,
      type: 'transfer',
      toAccountId: validTransaction.accountId,
    });
    expect(result.success).toBe(false);
  });

  it('rejects a transfer with no destination', () => {
    const result = createTransactionSchema.safeParse({ ...validTransaction, type: 'transfer' });
    expect(result.success).toBe(false);
  });

  it('requires an end date for a custom budget period', () => {
    expect(createBudgetSchema.safeParse({ ...validBudget, period: 'custom' }).success).toBe(false);
    expect(
      createBudgetSchema.safeParse({
        ...validBudget,
        period: 'custom',
        endDate: '2027-01-31T00:00:00+05:30',
      }).success
    ).toBe(true);
  });

  it('accepts a valid recurring template', () => {
    expect(createRecurringTransactionSchema.safeParse(validRecurring).success).toBe(true);
  });

  it('accepts a valid loan', () => {
    expect(
      createLoanSchema.safeParse({
        lender: 'HDFC',
        principal: 500000,
        interestRate: 8.5,
        emiAmount: 12000,
        tenureMonths: 60,
        startDate: '2026-01-01',
        dueDate: '2031-01-01',
        remainingBalance: 480000,
      }).success
    ).toBe(true);
  });
});
