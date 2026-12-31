export * from './finance';
export * from './api';

export type AppError = {
  code: string;
  message: string;
  details?: unknown;
};

/**
 * The return shape of every Server Action.
 *
 * A failure carries the message, and — when the failure came from a
 * `FinanceError` — the domain code and status too. Those two fields are what let
 * a REST route answer 403 for a forbidden family write and 404 for a row that is
 * not yours. Without them the route has only the message string, so every
 * rejection collapses to 422 and a client cannot tell "wrong payload" from
 * "not allowed", which are opposite fixes.
 */
export type ActionResult<T = void> =
  | { success: true; data: T }
  | { success: false; error: string; code?: string; statusCode?: number };

export type ServerActionState = {
  error?: string;
  success?: boolean;
  message?: string;
};
