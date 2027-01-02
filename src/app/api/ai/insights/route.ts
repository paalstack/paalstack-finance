import { generateInsights, type AiInsight } from '@/lib/ai/insights';
import { isAiEnabled } from '@/lib/ai/provider';
import { apiError, apiSuccess } from '@/lib/api';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { requireAuth } from '@/lib/auth/session';
import { ExternalServiceError, UnauthorizedError } from '@/lib/utils/error';

export const runtime = 'nodejs';
export const maxDuration = 30;
export const dynamic = 'force-dynamic';

/**
 * `docs/API_CONTRACT.md` §11.4 — proactive insights outside the chat.
 *
 * The last endpoint the contract listed as not built. Unlike every other AI route
 * this one is a plain `GET`: it takes no input, reads the caller's own data, and
 * returns a list. Nothing is persisted, because an insight is a sentence about
 * numbers that are already stored — caching it would only serve a stale reading.
 *
 * Rate limited on the read bucket rather than the AI message bucket. It is one model
 * call per request, so it is not free, but it does not consume the user's daily
 * message allowance: they did not spend a message, and charging them for a screen
 * refreshing itself would make the assistant feel metered.
 *
 * Returns an empty list rather than a 404 when there is nothing to say. "No insights"
 * is a normal state, not a missing resource.
 */
export const GET = async () => {
  try {
    const { user, error } = await requireAuth();
    if (error || !user) throw new UnauthorizedError();

    if (!isAiEnabled()) {
      throw new ExternalServiceError('AI', 'AI is not configured');
    }

    const limited = await enforceRateLimit(user.id, 'read');
    if (limited) return limited;

    const insights: AiInsight[] = await generateInsights(user.id);

    return apiSuccess({ insights });
  } catch (err) {
    return apiError(err);
  }
};
