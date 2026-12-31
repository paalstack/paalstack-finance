// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { READ_TOOL_NAMES } from './tools';
import { createFinanceMcpServer } from './server';

/**
 * What each token can see.
 *
 * The write tool is gated on registration, not only on the scope check inside it.
 * Both matter: the check is what stops the write, and the gate is what stops the
 * capability being advertised. `tools/list` is what an assistant shows a user, so
 * a read-only token that lists `add_transaction` invites a model to try it and
 * fail in front of them.
 */

const USER_ID = '11111111-1111-4111-8111-111111111111';
const TOKEN_ID = '22222222-2222-4222-8222-222222222222';

/** Reads the registered tool names out of a server, via its private registry. */
const toolNames = (scopes: string[]): string[] => {
  const server = createFinanceMcpServer({ userId: USER_ID, tokenId: TOKEN_ID, scopes });
  const registered = (server as unknown as { _registeredTools?: Record<string, unknown> })
    ._registeredTools;
  if (!registered) throw new Error('the SDK changed its tool registry shape; update this test');
  return Object.keys(registered).sort();
};

describe('what a read-only token sees', () => {
  it('gets exactly the six read tools', () => {
    expect(toolNames(['read'])).toEqual([...READ_TOOL_NAMES].sort());
  });

  it('does not see add_transaction', () => {
    expect(toolNames(['read'])).not.toContain('add_transaction');
  });

  it('still gets the reads when it has no scopes at all', () => {
    // A token with no scopes is a malformed row, but the safe reading is fewer
    // rights: reads are not gated, and nothing else appears.
    expect(toolNames([])).toEqual([...READ_TOOL_NAMES].sort());
  });
});

describe('what a write token sees', () => {
  it('gets the six reads plus add_transaction', () => {
    expect(toolNames(['read', 'write'])).toEqual([...READ_TOOL_NAMES, 'add_transaction'].sort());
  });

  it('gets the write tool even without read, because the scopes are independent', () => {
    // Not a supported mint, but the gate must not depend on `read` being present:
    // the write tool's own scope check is what authorises the write.
    expect(toolNames(['write'])).toContain('add_transaction');
  });
});

describe('the server itself', () => {
  it('is a fresh instance per call, so two identities cannot share one', () => {
    const a = createFinanceMcpServer({ userId: USER_ID, tokenId: TOKEN_ID, scopes: ['read'] });
    const b = createFinanceMcpServer({ userId: USER_ID, tokenId: TOKEN_ID, scopes: ['read'] });
    expect(a).not.toBe(b);
  });

  it('drops an unknown scope rather than treating it as write', () => {
    expect(toolNames(['read', 'admin'])).not.toContain('add_transaction');
  });
});
