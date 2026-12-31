// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  DEFAULT_TRANSACTION_PAGE,
  MAX_TRANSACTION_PAGE,
  READ_TOOL_NAMES,
  createReadTools,
} from './tools';

/**
 * Schema-level tests only. These do not touch the database: the point is that a
 * malformed tool call is refused before any query runs, which is the behaviour a
 * model-facing surface needs most. The queries themselves are verified live by
 * `scripts/verify-mcp.ts`.
 */

const tools = createReadTools('11111111-1111-4111-8111-111111111111');
const byName = new Map(tools.map((tool) => [tool.name, tool]));

const toolNamed = (name: string) => {
  const tool = byName.get(name);
  if (!tool) throw new Error(`no tool named ${name}`);
  return tool;
};

const schemaOf = (name: string) => toolNamed(name).inputSchema;

describe('the tool set', () => {
  it('is exactly the six read tools', () => {
    expect(tools.map((t) => t.name)).toEqual([...READ_TOOL_NAMES]);
  });

  it('names every tool in snake_case, so an agent can predict them', () => {
    for (const tool of tools) {
      expect(tool.name).toMatch(/^[a-z]+(_[a-z]+)+$/);
    }
  });

  it('gives every tool a description that says when to use it', () => {
    for (const tool of tools) {
      expect(tool.description.length).toBeGreaterThan(40);
      expect(tool.title.length).toBeGreaterThan(0);
    }
  });

  it('exposes no way to pass a user id', () => {
    // The identity is closed over. If a schema ever grows a `userId` field, a
    // model could choose whose data to read, which is the bug this shape exists
    // to make impossible. Collected first so the assertion is not conditional.
    const leaked = tools
      .map((tool) => (tool.inputSchema as unknown as { shape?: Record<string, unknown> }).shape)
      .filter((shape): shape is Record<string, unknown> => shape !== undefined)
      .flatMap((shape) => Object.keys(shape))
      .filter((key) => key === 'userId');

    expect(leaked).toEqual([]);
  });
});

describe('get_transactions input', () => {
  const schema = schemaOf('get_transactions');

  it('accepts an empty call and applies the default page size', () => {
    const parsed = schema.parse({}) as { limit: number };
    expect(parsed.limit).toBe(DEFAULT_TRANSACTION_PAGE);
  });

  it('refuses a page over the cap', () => {
    expect(schema.safeParse({ limit: MAX_TRANSACTION_PAGE + 1 }).success).toBe(false);
  });

  it('refuses a page of zero', () => {
    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
  });

  it('refuses a fractional page size', () => {
    expect(schema.safeParse({ limit: 2.5 }).success).toBe(false);
  });

  it('refuses an unknown type', () => {
    expect(schema.safeParse({ type: 'refund' }).success).toBe(false);
  });

  it('accepts the three real types', () => {
    for (const type of ['income', 'expense', 'transfer']) {
      expect(schema.safeParse({ type }).success).toBe(true);
    }
  });

  it('refuses a date that is not YYYY-MM-DD', () => {
    expect(schema.safeParse({ from: '31/12/2026' }).success).toBe(false);
    expect(schema.safeParse({ from: '2026-12-31' }).success).toBe(true);
  });

  it('refuses an id that is not a uuid', () => {
    expect(schema.safeParse({ accountId: 'my-account' }).success).toBe(false);
  });
});

describe('get_transaction input', () => {
  const schema = schemaOf('get_transaction');

  it('requires an id', () => {
    expect(schema.safeParse({}).success).toBe(false);
  });

  it('requires the id to be a uuid', () => {
    expect(schema.safeParse({ id: 'nope' }).success).toBe(false);
    expect(schema.safeParse({ id: '11111111-1111-4111-8111-111111111111' }).success).toBe(true);
  });
});

describe('get_spending_summary input', () => {
  const schema = schemaOf('get_spending_summary');

  it('defaults to expense and six months', () => {
    const parsed = schema.parse({}) as { type: string; months: number };
    expect(parsed.type).toBe('expense');
    expect(parsed.months).toBe(6);
  });

  it('refuses more than 24 months of trend', () => {
    expect(schema.safeParse({ months: 25 }).success).toBe(false);
    expect(schema.safeParse({ months: 24 }).success).toBe(true);
  });

  it('refuses a type that is neither income nor expense', () => {
    expect(schema.safeParse({ type: 'transfer' }).success).toBe(false);
  });
});

describe('get_budget_status and get_accounts input', () => {
  it('budget status takes no arguments and tolerates extras being absent', () => {
    expect(schemaOf('get_budget_status').safeParse({}).success).toBe(true);
  });

  it('accounts accepts no filter', () => {
    expect(schemaOf('get_accounts').safeParse({}).success).toBe(true);
  });

  it('accounts refuses a non-uuid family', () => {
    expect(schemaOf('get_accounts').safeParse({ familyId: 'family' }).success).toBe(false);
  });
});

describe('the date pair rule', () => {
  it('is enforced by the tool, not the schema, and says why', async () => {
    // `from` alone is a half-open range. The schema permits it so the tool can
    // give a message a person can act on, rather than a bare "invalid".
    const summary = toolNamed('get_spending_summary');

    await expect(
      summary.execute({ from: '2026-12-01', type: 'expense', months: 6 } as never)
    ).rejects.toThrow(/both from and to/i);
  });

  it('refuses a backwards range', async () => {
    const summary = toolNamed('get_spending_summary');
    await expect(
      summary.execute({
        from: '2026-12-31',
        to: '2026-12-01',
        type: 'expense',
        months: 6,
      } as never)
    ).rejects.toThrow(/after/i);
  });
});
