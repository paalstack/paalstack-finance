import { FinanceError } from '@/lib/utils/error';
import { logger } from '@/lib/utils/logger';
import { type ActionResult } from '@/types';

/**
 * Converts a thrown error into a failed `ActionResult`. Domain errors keep
 * their message so the caller sees "Account not found" rather than a generic
 * "Failed to create transaction"; anything else is logged and replaced with
 * the caller's fallback so internal details never reach the client.
 */
export const actionFailure = <T = never>(
  error: unknown,
  fallback: string,
  context?: string
): ActionResult<T> => {
  if (error instanceof FinanceError) {
    return {
      success: false,
      error: error.message,
      code: error.code,
      statusCode: error.statusCode,
    };
  }
  logger.error(`[${context ?? 'action'}]`, { error });
  return { success: false, error: fallback };
};
