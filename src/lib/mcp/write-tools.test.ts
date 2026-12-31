// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The write tool's rules, without a database.
 *
 * `createTransactionAction`, `findAccount`, `consumeRateLimit` and the idempotency
 * lookup are all mocked, so what is under test is exactly the part that decides
 * whether a write happens and what the user is told about it. The real write is
 * verified end to end by `scripts/verify-mcp-write.ts`, where a mock would prove
 * nothing.
 *
 * The highest-value assertion in this file is the first one: a read-only token
 * must not reach the action at all. Everything else is a rule about a bad input.
 */

const createTransactionMock = vi.fn();
const findAccountMock = vi.fn();
const consumeRateLimitMock = vi.fn();
const selectLimitMock = vi.fn();

vi.mock('@/lib/actions/transaction-actions', () => ({
  createTransactionAction: (...args: unknown[]) => createTransactionMock(...args),
}));

vi.mock('@/lib/api/queries', () => ({
  findAccount: (...args: unknown[]) => findAccountMock(...args),
}));

vi.mock('@/lib/api/rate-limit', () => ({
  consumeRateLimit: (...args: unknown[]) => consumeRateLimitMock(...args),
}));

vi.mock('@/lib/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => selectLimitMock(),
        }),
      }),
    }),
  },
}));

const { WRITE_TOOL_NAMES, createWriteTools, todayInIndia } = await import('./write-tools');

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN_ID = '22222222-2222-4222-8222-222222222222';
const ACCOUNT_ID = '33333333-3333-4333-8333-333333333333';

const readOnly = { tokenId: TOKEN_ID, userId: USER_ID, scopes: ['read'] as const };
const writable = { tokenId: TOKEN_ID, userId: USER_ID, scopes: ['read', 'write'] as const };

const toolFor = (principal: { tokenId: string; userId: string; scopes: readonly string[] }) => {
  const tools = createWriteTools({
    tokenId: principal.tokenId,
    userId: principal.userId,
    scopes: [...principal.scopes] as ('read' | 'write')[],
  });
  const tool = tools.find((t) => t.name === 'add_transaction');
  if (!tool) throw new Error('add_transaction is not registered');
  return tool;
};

/** A valid call, so each test only changes the one field it is about. */
const validCall = (overrides: Record<string, unknown> = {}) => ({
  accountId: ACCOUNT_ID,
  amount: 120,
  type: 'expense' as const,
  idempotencyKey: 'call-abc-123',
  ...overrides,
});

const run = (principal: Parameters<typeof toolFor>[0], input: Record<string, unknown>) =>
  toolFor(principal).execute(input as never);

beforeEach(() => {
  createTransactionMock.mockReset();
  findAccountMock.mockReset();
  consumeRateLimitMock.mockReset();
  selectLimitMock.mockReset();

  findAccountMock.mockResolvedValue({
    id: ACCOUNT_ID,
    name: 'HDFC Savings',
    currency: 'INR',
    familyId: null,
    userId: USER_ID,
    isArchived: false,
  });
  consumeRateLimitMock.mockReturnValue(null);
  selectLimitMock.mockResolvedValue([]);
  // Echoes the amount it was handed. A fixed '120.00' here would make every
  // warning threshold read 120 and never fire, which is the kind of fixture that
  // makes a test pass while the behaviour is untested.
  createTransactionMock.mockImplementation(
    async (input: { amount: number; type: string; description?: string }) => ({
      success: true,
      data: {
        id: '55555555-5555-4555-8555-555555555555',
        userId: USER_ID,
        familyId: null,
        accountId: ACCOUNT_ID,
        categoryId: null,
        toAccountId: null,
        type: input.type,
        status: 'completed',
        amount: input.amount.toFixed(2),
        currency: 'INR',
        description: input.description ?? 'coffee',
        notes: null,
        transactionDate: '2026-12-31',
        isRecurring: false,
        recurringId: null,
        tags: null,
        createdAt: new Date('2026-12-31T10:00:00.000Z'),
        updatedAt: new Date('2026-12-31T10:00:00.000Z'),
      },
    })
  );
});

describe('the tool set', () => {
  it('is exactly one tool', () => {
    expect(WRITE_TOOL_NAMES).toEqual(['add_transaction']);
    expect(
      createWriteTools({ tokenId: TOKEN_ID, userId: USER_ID, scopes: ['read', 'write'] })
    ).toHaveLength(1);
  });

  it('exposes no way to pass a user id', () => {
    const shape = (toolFor(writable).inputSchema as unknown as { shape: Record<string, unknown> })
      .shape;
    expect(Object.keys(shape)).not.toContain('userId');
  });

  it('exposes no transfer type', () => {
    // A transfer needs a second account and a read-back naming both sides.
    const schema = toolFor(writable).inputSchema;
    expect(schema.safeParse(validCall({ type: 'transfer' })).success).toBe(false);
  });
});

describe('the write scope', () => {
  it('a read-only token is refused before anything is read or written', async () => {
    await expect(run(readOnly, validCall())).rejects.toThrow(/read-only/i);

    // The point of the test: not one dependency was touched.
    expect(createTransactionMock).not.toHaveBeenCalled();
    expect(findAccountMock).not.toHaveBeenCalled();
    expect(consumeRateLimitMock).not.toHaveBeenCalled();
  });

  it('the refusal names the fix', async () => {
    await expect(run(readOnly, validCall())).rejects.toThrow(/write/);
  });

  it('a token with no scopes at all is refused', async () => {
    await expect(
      run({ tokenId: TOKEN_ID, userId: USER_ID, scopes: [] }, validCall())
    ).rejects.toThrow(/read-only/i);
  });

  it('a write token proceeds', async () => {
    await run(writable, validCall());
    expect(createTransactionMock).toHaveBeenCalledTimes(1);
  });
});

describe('the idempotency key', () => {
  it('is required, and the message says what to send', () => {
    const result = toolFor(writable).inputSchema.safeParse({
      accountId: ACCOUNT_ID,
      amount: 120,
      type: 'expense',
    });

    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error.issues[0]?.message).toMatch(/idempotencyKey is required/i);
    expect(result.error.issues[0]?.message).toMatch(/tool call/i);
  });

  it('refuses an empty key', () => {
    expect(toolFor(writable).inputSchema.safeParse(validCall({ idempotencyKey: '' })).success).toBe(
      false
    );
  });

  it('passes the key through to the action', async () => {
    await run(writable, validCall({ idempotencyKey: 'my-call-id' }));
    const [, key] = createTransactionMock.mock.calls[0] as [unknown, string];
    expect(key).toBe('my-call-id');
  });

  it('reports a replay when the key was already completed for the same row', async () => {
    const ROW_ID = '55555555-5555-4555-8555-555555555555';
    selectLimitMock.mockResolvedValue([{ status: 'completed', response: { id: ROW_ID } }]);

    const result = (await run(writable, validCall())) as {
      replayed: boolean;
      confirmation: string;
    };

    expect(result.replayed).toBe(true);
    expect(result.confirmation).toMatch(/already recorded/i);
  });

  it('does not report a replay on a first write', async () => {
    const result = (await run(writable, validCall())) as { replayed: boolean };
    expect(result.replayed).toBe(false);
  });
});

describe('the amount rules', () => {
  it('refuses zero and negative amounts', () => {
    expect(toolFor(writable).inputSchema.safeParse(validCall({ amount: 0 })).success).toBe(false);
    expect(toolFor(writable).inputSchema.safeParse(validCall({ amount: -5 })).success).toBe(false);
  });

  it('refuses an amount over the plausible cap', () => {
    // The cap is 50 lakh (5,000,000), imported from the voice guard, so one rupee
    // over it is 5,000,001.
    expect(toolFor(writable).inputSchema.safeParse(validCall({ amount: 5_000_001 })).success).toBe(
      false
    );
  });

  it('accepts the cap itself', () => {
    expect(toolFor(writable).inputSchema.safeParse(validCall({ amount: 5_000_000 })).success).toBe(
      true
    );
  });

  it('refuses a fractional amount and offers the whole-rupee reading', async () => {
    // The "45.5 for 45,000" recogniser bug, seen through the write path.
    await expect(run(writable, validCall({ amount: 45.5 }))).rejects.toThrow(/4550/);
    expect(createTransactionMock).not.toHaveBeenCalled();
  });

  it('refuses a fraction even when it is a plausible price', async () => {
    await expect(run(writable, validCall({ amount: 120.5 }))).rejects.toThrow(/not a whole rupee/i);
  });
});

describe('the date rules', () => {
  it('defaults to today in India, not UTC', async () => {
    await run(writable, validCall({ date: undefined }));
    const [input] = createTransactionMock.mock.calls[0] as [{ date: string }];
    expect(input.date).toBe(todayInIndia());
  });

  it('refuses a future date and names both dates', async () => {
    await expect(run(writable, validCall({ date: '2099-01-01' }))).rejects.toThrow(/future/i);
    await expect(run(writable, validCall({ date: '2099-01-01' }))).rejects.toThrow(/2099-01-01/);
  });

  it('accepts today', async () => {
    await expect(run(writable, validCall({ date: todayInIndia() }))).resolves.toBeDefined();
  });

  it('refuses a date that is not YYYY-MM-DD', () => {
    expect(toolFor(writable).inputSchema.safeParse(validCall({ date: '31/12/2026' })).success).toBe(
      false
    );
  });
});

describe('the account', () => {
  it('refuses an account this token cannot see, and says where to get one', async () => {
    findAccountMock.mockResolvedValue(null);
    await expect(run(writable, validCall())).rejects.toThrow(/get_accounts/);
    expect(createTransactionMock).not.toHaveBeenCalled();
  });

  it('uses the account currency rather than assuming INR', async () => {
    findAccountMock.mockResolvedValue({
      id: ACCOUNT_ID,
      name: 'USD Wallet',
      currency: 'USD',
      familyId: null,
      userId: USER_ID,
      isArchived: false,
    });

    await run(writable, validCall());
    const [input] = createTransactionMock.mock.calls[0] as [{ currency: string }];
    expect(input.currency).toBe('USD');
  });
});

describe('the read-back', () => {
  it('names the account, the amount and the date', async () => {
    const result = (await run(writable, validCall())) as { confirmation: string };
    const line = result.confirmation;

    expect(line).toContain('HDFC Savings');
    expect(line).toContain('120');
    expect(line).toContain('2026-12-31');
    expect(line).toMatch(/^Spent/);
  });

  it('says Received for income', async () => {
    const result = (await run(writable, validCall({ type: 'income', amount: 5000 }))) as {
      confirmation: string;
    };
    expect(result.confirmation).toMatch(/^Received/);
  });

  it('warns on income at or above the lower threshold', async () => {
    const result = (await run(writable, validCall({ type: 'income', amount: 1000 }))) as {
      warnings: string[];
    };
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('warns on a large expense', async () => {
    const result = (await run(writable, validCall({ amount: 25_000 }))) as { warnings: string[] };
    expect(result.warnings.join(' ')).toMatch(/large/i);
  });

  it('does not warn on an ordinary expense', async () => {
    const result = (await run(writable, validCall())) as { warnings: string[] };
    expect(result.warnings).toEqual([]);
  });

  it('returns a number for the amount, not the numeric string', async () => {
    const result = (await run(writable, validCall())) as { transaction: { amount: unknown } };
    expect(typeof result.transaction.amount).toBe('number');
  });
});

describe('the rate limit', () => {
  it('refuses when the budget is spent, and names the delay', async () => {
    consumeRateLimitMock.mockReturnValue(7);
    await expect(run(writable, validCall())).rejects.toThrow(/7 second/);
    expect(createTransactionMock).not.toHaveBeenCalled();
  });

  it('uses the write budget, not the read one', async () => {
    await run(writable, validCall());
    const [, name] = consumeRateLimitMock.mock.calls[0] as [string, string];
    expect(name).toBe('write');
  });
});

describe('action failures', () => {
  it('passes the action message through instead of a generic error', async () => {
    createTransactionMock.mockResolvedValue({
      success: false,
      error: 'You do not have permission to write to this family',
    });

    await expect(run(writable, validCall())).rejects.toThrow(/permission/i);
  });

  it('does not report a replay when the write failed', async () => {
    createTransactionMock.mockResolvedValue({ success: false, error: 'boom' });
    await expect(run(writable, validCall())).rejects.toThrow(/boom/);
  });
});
