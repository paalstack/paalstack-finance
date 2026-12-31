import { revalidateTag, unstable_cache } from 'next/cache';

import { logger } from '@/lib/utils/logger';

/**
 * Per-user cache tag for the spend/budget/EMI aggregation queries backing
 * the AI tools (`lib/ai/tools.ts`). A short `revalidate` window bounds
 * staleness even if a call site forgets to invalidate, but the real
 * correctness guarantee is `revalidateFinanceCache` — call it from every
 * mutation that changes transactions/budgets/loans (see the transaction,
 * budget, and loan Server Actions) so a user never gets a stale answer to
 * "how much did I spend" right after logging a new expense.
 */
export const getFinanceCacheTag = (userId: string): string => `finance:${userId}`;

/**
 * Invalidates the caller's cached aggregates.
 *
 * `revalidateTag`, not `updateTag`. `updateTag` reads better for
 * read-your-own-writes, but it throws outside a Server Action:
 *
 *   updateTag can only be called from within a Server Action.
 *
 * That matters more than the naming, because this function is called *after*
 * the database write has committed. A throw there does not roll the write back;
 * it turns a successful commit into an error response, so the client believes
 * the transaction failed, retries, and now the ledger has it twice. Every write
 * path here — Server Action or REST route — must be able to call this.
 *
 * The `'max'` profile expires the tag immediately rather than serving one more
 * stale response, which is the behaviour the original `updateTag` call was
 * chosen for.
 *
 * Swallowed on failure for the same reason: a cache that cannot be invalidated
 * costs one stale aggregate for at most 60 seconds (the `revalidate` window
 * below). Failing the request would cost a duplicated transaction.
 */
export const revalidateFinanceCache = (userId: string): void => {
  try {
    revalidateTag(getFinanceCacheTag(userId), 'max');
  } catch (error) {
    logger.warn(
      '[revalidateFinanceCache] tag invalidation failed; aggregates may be stale for up to 60s',
      {
        userId,
        error: error instanceof Error ? error.message : String(error),
      }
    );
  }
};

/** Wraps an aggregation query with a 60s cache scoped to one user, tagged for on-write invalidation. */
export const cacheFinanceQuery = <Args extends unknown[], Result>(
  userId: string,
  keyPrefix: string,
  fn: (...args: Args) => Promise<Result>
) =>
  unstable_cache(fn, [keyPrefix, userId], {
    tags: [getFinanceCacheTag(userId)],
    revalidate: 60,
  });
