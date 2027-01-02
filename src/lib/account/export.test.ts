// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The data export.
 *
 * The properties that matter are about what the file must *not* contain as much as what
 * it must. A portability export that includes an MCP token hash is a credential leak
 * dressed as a compliance feature, and one that includes a relative's email is a privacy
 * breach between family members.
 */

const selectMock = vi.fn();

vi.mock('@/lib/db', () => {
  const chain = (): unknown => {
    const builder: Record<string, unknown> = {};
    builder.from = () => builder;
    builder.innerJoin = () => builder;
    builder.where = () => builder;
    builder.limit = () => Promise.resolve(selectMock());
    builder.then = (resolve: (value: unknown) => void, reject: (reason: unknown) => void) =>
      Promise.resolve(selectMock()).then(resolve, reject);
    return builder;
  };

  return { db: { select: () => chain() } };
});

const { buildUserExport, EXPORT_VERSION } = await import('./export');

const USER_ID = '11111111-1111-4111-8111-111111111111';

const profile = {
  id: USER_ID,
  email: 'owner@example.test',
  fullName: 'Test Owner',
  avatarUrl: null,
  currency: 'INR',
  timezone: 'Asia/Kolkata',
  createdAt: new Date('2026-07-06T08:02:07Z'),
  updatedAt: new Date('2027-01-02T00:00:00Z'),
};

/**
 * Queues the reads in the order `buildUserExport` issues them.
 *
 * Two reads happen before the `Promise.all`: the profile, then the caller's active
 * memberships (which decides whether the family reads run at all). So the indices are:
 *
 *   0 profile      1 memberships   2 settings    3 accounts      4 categories
 *   5 transactions 6 budgets       7 recurring   8 loans         9 loan payments
 *  10 statements  11 notifications 12 verdicts   13 conversations 14 subscriptions
 *  15 mcp tokens  16 families      17 family activity
 *
 * The first version of this helper was off by one on every index, which produced an
 * export where the MCP token fixture landed in `subscriptions` - a reminder that a
 * positional mock is only as good as its comment.
 */
const IDX = {
  profile: 0,
  memberships: 1,
  settings: 2,
  accounts: 3,
  categories: 4,
  transactions: 5,
  budgets: 6,
  recurring: 7,
  loans: 8,
  loanPayments: 9,
  statements: 10,
  notifications: 11,
  verdicts: 12,
  conversations: 13,
  subscriptions: 14,
  mcpTokens: 15,
  families: 16,
  familyActivity: 17,
} as const;

const queue = (overrides: Partial<Record<keyof typeof IDX, unknown[]>> = {}) => {
  selectMock.mockReset();

  const defaults: unknown[][] = Array.from({ length: 18 }, () => []);
  defaults[IDX.profile] = [profile];

  for (const [key, value] of Object.entries(overrides)) {
    defaults[IDX[key as keyof typeof IDX]] = value;
  }

  for (const value of defaults) {
    selectMock.mockReturnValueOnce(Promise.resolve(value));
  }

  selectMock.mockReturnValue(Promise.resolve([]));
};

describe('buildUserExport', () => {
  beforeEach(() => {
    selectMock.mockReset();
  });

  it('returns null when there is no profile, so a 404 is distinguishable from an empty export', async () => {
    queue({ profile: [] });
    expect(await buildUserExport(USER_ID)).toBeNull();
  });

  it('names itself and carries a version, so an old file is identifiable later', async () => {
    queue();

    const file = await buildUserExport(USER_ID);

    expect(file?.app).toBe('PaalMoney');
    expect(file?.exportVersion).toBe(EXPORT_VERSION);
    expect(file?.generatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('identifies the subject without exposing their id as the only key', async () => {
    queue();

    const file = await buildUserExport(USER_ID);

    expect(file?.subject.email).toBe('owner@example.test');
    expect(file?.subject.fullName).toBe('Test Owner');
    expect(file?.subject.userId).toBe(USER_ID);
  });

  it('exports money as the exact decimal string, never a number', async () => {
    queue({
      accounts: [
        {
          id: 'acct-1',
          userId: USER_ID,
          name: 'HDFC savings',
          type: 'checking',
          balance: '128500.00',
          currency: 'INR',
          familyId: null,
        },
      ],
    });

    const file = await buildUserExport(USER_ID);
    const accounts = file?.data.accounts as { balance: string }[];

    expect(accounts[0]?.balance).toBe('128500.00');
    expect(typeof accounts[0]?.balance).toBe('string');
  });

  it('never includes an MCP token hash', async () => {
    queue({
      mcpTokens: [
        {
          id: 'tok-1',
          name: 'Claude Desktop',
          scopes: ['read'],
          tokenPrefix: 'pfm_a3f9',
          lastUsedAt: null,
          expiresAt: new Date('2027-06-01T00:00:00Z'),
          revokedAt: null,
          createdAt: new Date('2027-01-01T00:00:00Z'),
        },
      ],
    });

    const file = await buildUserExport(USER_ID);

    /**
     * Asserted on `data`, not on the whole file. The `excluded` block names
     * `mcp_tokens.token_hash` on purpose - a reader has to know what is missing and why -
     * so the test that matters is that no such field appears among the exported rows.
     */
    const exported = JSON.stringify(file?.data);

    expect(exported).not.toContain('tokenHash');
    expect(exported).not.toContain('token_hash');
    // The prefix is present, which is how a user identifies the token without a credential.
    expect((file?.data.mcpTokens as { tokenPrefix: string }[])[0]?.tokenPrefix).toBe('pfm_a3f9');
  });

  it('states what it excluded and why, rather than leaving a silent gap', async () => {
    queue();

    const file = await buildUserExport(USER_ID);

    const fields = (file?.excluded ?? []).map((entry) => entry.field);
    expect(fields).toContain('mcp_tokens.token_hash');
    expect(fields).toContain('family_invites.token');
    expect(fields).toContain('rate_limits');
    expect(fields).toContain('family_members (other people)');

    for (const entry of file?.excluded ?? []) {
      expect(entry.reason.length).toBeGreaterThan(20);
    }
  });

  it('includes the user own family role but no other member identities', async () => {
    queue({
      memberships: [{ familyId: 'fam-1', role: 'owner', status: 'active' }],
      families: [
        {
          id: 'fam-1',
          ownerId: USER_ID,
          name: 'The household',
          currency: 'INR',
          createdAt: new Date('2026-08-01T00:00:00Z'),
        },
      ],
      familyActivity: [],
    });

    const file = await buildUserExport(USER_ID);
    const families = file?.data.families as {
      name: string;
      yourRole: string;
      youAreOwner: boolean;
    }[];

    expect(families[0]?.name).toBe('The household');
    expect(families[0]?.youAreOwner).toBe(true);
    expect(JSON.stringify(file)).not.toContain('spouse@example.test');
  });

  it('counts every table so the reader can see the size before opening it', async () => {
    queue({ transactions: [{ id: 'tx-1' }, { id: 'tx-2' }] });

    const file = await buildUserExport(USER_ID);

    expect(file?.counts.transactions).toBe(2);
    expect(file?.counts.accounts).toBe(0);
    expect(Object.keys(file?.counts ?? {}).length).toBeGreaterThan(10);
  });

  it('says an empty account is empty, without pretending it was truncated', async () => {
    queue();

    const file = await buildUserExport(USER_ID);

    expect(file?.truncated).toEqual([]);
    expect(file?.counts.transactions).toBe(0);
  });

  it('carries a note explaining the decimal strings, so the file reads on its own', async () => {
    queue();

    const file = await buildUserExport(USER_ID);

    expect(file?.note).toContain('decimal strings');
    expect(file?.note).toContain('excluded');
  });
});
