// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { revalidateFinanceCache } from './cache';

/**
 * `revalidateFinanceCache` is called *after* a database write has committed, so
 * it must never throw.
 *
 * The defect this pins: the function used `updateTag`, which throws outside a
 * Server Action:
 *
 *   updateTag can only be called from within a Server Action.
 *
 * The write had already committed by then, so the transaction existed while the
 * client got a 422. A retry would post it a second time. One stale aggregate for
 * 60 seconds is a far cheaper failure than a duplicated transaction.
 */
describe('revalidateFinanceCache', () => {
  it('does not throw outside a Server Action', () => {
    expect(() => revalidateFinanceCache('00000000-0000-0000-0000-000000000000')).not.toThrow();
  });

  it('does not throw for a user id that has no cache entries', () => {
    expect(() => revalidateFinanceCache('no-such-user')).not.toThrow();
  });
});
