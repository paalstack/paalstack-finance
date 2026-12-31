import { describe, expect, it } from 'vitest';

import { currentRequestScope, runWithRequestScope } from './request-scope';

/**
 * The request scope is the mechanism that lets one set of Server Actions serve
 * two auth mechanisms. If it leaks across concurrent requests, a mobile caller
 * can act as another mobile caller, which is the cross-tenant bug this layer
 * exists to prevent.
 *
 * These tests use a fake user rather than a real session: the thing under test
 * is the isolation, not Supabase.
 */
const fakeUser = (id: string) => ({ id, email: `${id}@example.test` }) as never;

/** A scope as the REST layer builds one for a bearer-token caller. */
const supabaseScope = (id: string) => ({
  user: fakeUser(id),
  accessToken: `token-${id}`,
  verifiedBy: 'supabase' as const,
  scopes: [],
});

describe('runWithRequestScope', () => {
  it('exposes the user inside the callback', async () => {
    const seen = await runWithRequestScope(supabaseScope('user-a'), async () =>
      currentRequestScope()
    );
    expect(seen?.user.id).toBe('user-a');
  });

  it('does not expose a scope outside the callback', async () => {
    await runWithRequestScope(supabaseScope('user-a'), async () => undefined);
    expect(currentRequestScope()).toBeUndefined();
  });

  it('keeps two concurrent callers separate', async () => {
    // The failure this guards against: a module-level variable instead of
    // AsyncLocalStorage, where both callbacks would read whichever user was set
    // last.
    const read = (id: string) =>
      runWithRequestScope(supabaseScope(id), async () => {
        // Yield so both callbacks interleave if they are going to.
        await new Promise((resolve) => setTimeout(resolve, 5));
        return currentRequestScope()?.user.id;
      });

    const [a, b] = await Promise.all([read('user-a'), read('user-b')]);
    expect(a).toBe('user-a');
    expect(b).toBe('user-b');
  });

  it('propagates through nested awaits', async () => {
    // requireAuth is called several frames deep, inside action code, inside a
    // route handler. A scope that only works at the top level would be useless.
    const deep = async (): Promise<string | undefined> => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentRequestScope()?.user.id;
    };

    const seen = await runWithRequestScope(supabaseScope('deep-user'), async () => deep());
    expect(seen).toBe('deep-user');
  });

  it('carries a null access token for an MCP-token scope', async () => {
    // The scope type used to be `accessToken: string`, which made this
    // unrepresentable and is why the first MCP attempt passed `undefined`
    // straight into a header. The type now admits the truth.
    const seen = await runWithRequestScope(
      {
        user: fakeUser('mcp-user'),
        accessToken: null,
        verifiedBy: 'mcp-token',
        scopes: ['read', 'write'],
      },
      async () => currentRequestScope()
    );

    expect(seen?.verifiedBy).toBe('mcp-token');
    expect(seen?.accessToken).toBeNull();
    expect(seen?.scopes).toEqual(['read', 'write']);
  });
});
