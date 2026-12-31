import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Guards the extraction boundary for the future monorepo split.
 *
 * `src/lib/validations/` is the transaction contract that the web app, the MCP
 * server and the mobile client will all share. It is currently pure: Zod
 * schemas and nothing else. That is what makes moving it to `packages/contracts`
 * a `git mv` instead of a refactor.
 *
 * It only stays that way if nobody imports a server-only module into it. One
 * `import { headers } from 'next/headers'` and the package can no longer be
 * consumed by a React Native client, which is a discovery nobody wants to make
 * at the moment of the split.
 *
 * This is cheaper to hold than to re-establish, so it is asserted rather than
 * documented.
 */

const VALIDATIONS_DIR = join(process.cwd(), 'src/lib/validations');

/**
 * Imports that would pin the contract to one runtime.
 *
 * - `next/*` and `react` pin it to the web app.
 * - `server-only` pins it to the server.
 * - `@/lib/db` and `@/lib/auth` drag the whole data layer in behind it.
 * - `@/lib/actions` would make the contract depend on its own consumers.
 */
const FORBIDDEN = [
  /from\s+['"]next\//,
  /from\s+['"]react['"]/,
  /from\s+['"]server-only['"]/,
  /from\s+['"]@\/lib\/db/,
  /from\s+['"]@\/lib\/auth/,
  /from\s+['"]@\/lib\/actions/,
  /from\s+['"]@\/lib\/ai/,
];

const sourceFiles = (): string[] =>
  readdirSync(VALIDATIONS_DIR)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => join(VALIDATIONS_DIR, name));

describe('the validation contract is extractable', () => {
  it('has files to check', () => {
    // If this fails the path moved and the guard has been silently disabled,
    // which would be worse than no guard at all.
    expect(sourceFiles().length).toBeGreaterThan(5);
  });

  it.each(sourceFiles())('%s imports nothing runtime-specific', (path) => {
    const source = readFileSync(path, 'utf8');
    const violations = FORBIDDEN.filter((pattern) => pattern.test(source)).map(
      (pattern) => pattern.source
    );
    expect(violations, `${path} must stay free of runtime imports`).toEqual([]);
  });

  it('depends on zod and nothing else at runtime', () => {
    for (const path of sourceFiles()) {
      const source = readFileSync(path, 'utf8');
      const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
      for (const specifier of imports) {
        if (!specifier) continue;
        const allowed =
          specifier === 'zod' || specifier.startsWith('./') || specifier.startsWith('../');
        expect(
          allowed,
          `${path} imports ${specifier}, which will not travel to another runtime`
        ).toBe(true);
      }
    }
  });
});
