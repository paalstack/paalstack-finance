/**
 * Re-exports of the shared response helpers, under names the route handlers use.
 *
 * `response.ts` is the module the API contract points at (§1.2), so it is the
 * one that owns the envelope. This file exists only so a handler reads
 * `ok(...)` / `handleRouteError(...)` rather than importing a module with two
 * more similarly-named exports, and so there is exactly one implementation
 * rather than two that drift.
 */
export {
  apiCreated as created,
  apiDeleted as deleted,
  apiError as handleRouteError,
  apiFailure as failure,
  apiPaginated as paginated,
  apiSuccess as ok,
  fromActionResult,
  withApiErrorHandling,
} from './response';
