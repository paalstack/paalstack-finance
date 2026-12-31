import { z } from 'zod';

import { authenticateRequest, withUser } from '@/lib/api/auth';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { created, failure, handleRouteError, ok } from '@/lib/api/respond';
import { MCP_TOKEN_SCOPES } from '@/lib/db/schema/mcp-tokens';
import {
  DEFAULT_TTL_DAYS,
  MAX_TTL_DAYS,
  MIN_TTL_DAYS,
  listTokens,
  mintToken,
} from '@/lib/mcp/tokens';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * Token management for MCP connectors.
 *
 * Without this, the only way to get a token was a `psql` prompt, which means the
 * feature works for exactly one person. Minting needs to be something a signed-in
 * user can do from the app.
 *
 * Authentication is a Supabase session, not an MCP token: a `pfm_` token cannot
 * mint another one. If it could, a leaked read token could be escalated into a
 * write token by the holder, and revocation would mean nothing because the
 * attacker would already have a replacement.
 *
 * The plaintext comes back from POST exactly once and is never retrievable again.
 * GET returns summaries only, which is why the settings screen can list tokens
 * without the server ever holding a usable credential.
 */

const mintBodySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'Give the token a name so you can tell it apart later')
    .max(60, 'Keep the name under 60 characters'),
  scopes: z
    .array(z.enum(MCP_TOKEN_SCOPES))
    .min(1, 'A token needs at least one scope')
    .default(['read']),
  ttlDays: z.number().int().min(MIN_TTL_DAYS).max(MAX_TTL_DAYS).default(DEFAULT_TTL_DAYS),
});

/** GET /api/mcp-tokens — the caller's tokens, newest first. Never includes the hash. */
export const GET = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'read');
  if (limited) return limited;

  try {
    return ok({ tokens: await listTokens(auth.user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
};

/**
 * POST /api/mcp-tokens — mint one.
 *
 * Rate limited as a **write**. Minting is not a money-moving operation, but it
 * produces a credential, and a client looping on it would fill the table with live
 * tokens faster than the settings screen can show them.
 *
 * The response is 201 with the plaintext under `token`, and it is the last time
 * that value exists anywhere outside the caller's hands.
 */
export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return failure(400, ERROR_CODES.VALIDATION_ERROR, 'Request body must be valid JSON');
  }

  const parsed = mintBodySchema.safeParse(body);
  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid token request',
      parsed.error.issues
    );
  }

  try {
    const minted = await withUser(auth, () => mintToken(auth.user.id, parsed.data));

    return created(
      {
        id: minted.id,
        name: minted.name,
        prefix: minted.prefix,
        scopes: minted.scopes,
        expiresAt: minted.expiresAt,
        /**
         * The only time this value is ever returned. Not retrievable, not
         * recoverable: losing it means minting another, which is why revoking is
         * cheap and rotation costs thirty seconds.
         */
        token: minted.token,
        usage:
          'Send it as "Authorization: Bearer <token>" to POST /api/mcp. Store it now: it cannot be shown again.',
      },
      '/api/mcp-tokens'
    );
  } catch (error) {
    return handleRouteError(error);
  }
};

export const dynamic = 'force-dynamic';
