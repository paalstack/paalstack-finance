// @vitest-environment node

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The security test for the MCP auth path.
 *
 * The defect this pins down: `withUser` used to build a request scope only when
 * `accessToken` was truthy. An MCP caller has no Supabase token, so it ran with
 * no scope, `requireAuth()` fell through to the cookie path, and the request was
 * served as whoever the cookie jar held. Nothing threw. On a machine where the
 * user is signed into the web app in the same browser profile that configured
 * the connector, that is a silent cross-identity write.
 *
 * These tests mock the Supabase layer so they can assert what it was *asked* to
 * do, which is the whole point: the claim is not just "returns the right user"
 * but "never consults cookies at all".
 */

const COOKIE_USER_ID = 'cookie-user';
const TOKEN_USER_ID = 'mcp-token-user';

const getUserFromCookieMock = vi.fn(async () => ({
  data: { user: { id: COOKIE_USER_ID, email: `${COOKIE_USER_ID}@example.test` } },
  error: null,
}));

const upsertMock = vi.fn(async () => ({ error: null }));

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    auth: { getUser: getUserFromCookieMock },
    from: () => ({ upsert: upsertMock }),
  })),
  createClientWithToken: vi.fn((token: string) => ({
    auth: { getUser: vi.fn(async () => ({ data: { user: null }, error: null })) },
    from: () => ({ upsert: upsertMock }),
    __token: token,
  })),
}));

const { withUser } = await import('@/lib/api/auth');
const { requireAuth } = await import('@/lib/auth/session');
const { currentSupabaseClient } = await import('@/lib/auth/request-scope');
const { UnauthorizedError } = await import('@/lib/utils/error');

const mcpUser = { id: TOKEN_USER_ID, email: `${TOKEN_USER_ID}@example.test` } as never;

beforeEach(() => {
  getUserFromCookieMock.mockClear();
  upsertMock.mockClear();
});

describe('an MCP-token request never reads cookies', () => {
  it('resolves to the token user with a valid cookie sitting right there', async () => {
    // The cookie client would happily return COOKIE_USER_ID if asked. That is
    // the trap: the bug is invisible unless the cookie is present.
    const resolved = await withUser(
      { user: mcpUser, accessToken: null },
      async () => {
        const { user } = await requireAuth();
        return user?.id;
      },
      { verifiedBy: 'mcp-token', scopes: ['read'] }
    );

    expect(resolved).toBe(TOKEN_USER_ID);
    expect(getUserFromCookieMock).not.toHaveBeenCalled();
  });

  it('does not sync a profile for a token caller', async () => {
    // The row is guaranteed by the foreign key on mcp_tokens.user_id, and the
    // upsert would need a Supabase client this caller cannot have.
    await withUser({ user: mcpUser, accessToken: null }, async () => requireAuth(), {
      verifiedBy: 'mcp-token',
    });

    expect(upsertMock).not.toHaveBeenCalled();
  });

  it('throws rather than sending Bearer undefined to Supabase', async () => {
    // The old code passed scope.accessToken into createClientWithToken, which
    // built `Authorization: Bearer undefined`. Supabase treats that as an
    // anonymous request instead of an error, so a query intended for the user
    // would silently run as nobody.
    await expect(
      withUser({ user: mcpUser, accessToken: null }, async () => currentSupabaseClient(), {
        verifiedBy: 'mcp-token',
      })
    ).rejects.toBeInstanceOf(UnauthorizedError);
  });

  it('returns a null client from requireAuth rather than a wrong one', async () => {
    const { supabase, user } = await withUser(
      { user: mcpUser, accessToken: null },
      async () => requireAuth(),
      { verifiedBy: 'mcp-token' }
    );

    expect(supabase).toBeNull();
    expect(user?.id).toBe(TOKEN_USER_ID);
  });
});

describe('a Supabase bearer request still gets a real client', () => {
  it('builds one from the token and skips cookies', async () => {
    const client = await withUser(
      { user: mcpUser, accessToken: 'supabase-jwt' },
      async () => currentSupabaseClient(),
      { verifiedBy: 'supabase' }
    );

    expect((client as unknown as { __token?: string }).__token).toBe('supabase-jwt');
    expect(getUserFromCookieMock).not.toHaveBeenCalled();
  });

  it('establishes a scope even though it is the default verifier', async () => {
    // withUser must scope whenever the caller is authenticated. The previous
    // gate was `auth.accessToken ? ... : fn()`, so this assertion is the
    // regression test for it.
    const seen = await withUser({ user: mcpUser, accessToken: null }, async () => {
      const { user } = await requireAuth();
      return user?.id;
    });

    expect(seen).toBe(TOKEN_USER_ID);
  });
});
