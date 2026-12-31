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

describe('runWithRequestScope', () => {
  it('exposes the user inside the callback', async () => {
    const scope = { user: fakeUser('user-a'), accessToken: 'token-a' };
    const seen = await runWithRequestScope(scope, async () => currentRequestScope());
    expect(seen?.user.id).toBe('user-a');
  });

  it('does not expose a scope outside the callback', async () => {
    await runWithRequestScope(
      { user: fakeUser('user-a'), accessToken: 'token-a' },
      async () => undefined
    );
    expect(currentRequestScope()).toBeUndefined();
  });

  it('keeps two concurrent callers separate', async () => {
    // The failure this guards against: a module-level variable instead of
    // AsyncLocalStorage, where both callbacks would read whichever user was set
    // last.
    const read = (id: string) =>
      runWithRequestScope({ user: fakeUser(id), accessToken: `token-${id}` }, async () => {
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

    const seen = await runWithRequestScope(
      { user: fakeUser('deep-user'), accessToken: 'token' },
      async () => deep()
    );
    expect(seen).toBe('deep-user');
  });
});
