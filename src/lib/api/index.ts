/**
 * The REST layer's public surface.
 *
 * `response` owns the envelope, `auth` authenticates a request, `queries` reads
 * through the server with the caller's scope, and `respond` re-exports the
 * envelope helpers under the names the handlers use. Imported through this
 * barrel so the module boundaries stay visible in one file rather than being
 * rediscovered by grep.
 */
export * from './response';
export { authenticateRequest, withUser, type RouteAuth } from './auth';
export * from './queries';
