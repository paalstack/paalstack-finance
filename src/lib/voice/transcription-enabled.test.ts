// @vitest-environment node

import { describe, expect, it } from 'vitest';

import { transcriptionConfigured } from './transcribe';

/**
 * The one boolean `/voice` uses to decide whether to offer a recorder.
 *
 * Worth pinning because it is the whole fix. Production has no
 * `TRANSCRIBE_API_KEY`, and `/voice` used to render a working microphone button
 * regardless: the customer granted microphone permission and then every recording
 * came back 503. The screen now asks this rule first, so a wrong answer here puts
 * the dead button back.
 *
 * The two variables are not interchangeable. The provider client needs a key to
 * authenticate and a base URL to reach, so a deployment holding one and not the
 * other cannot transcribe.
 *
 * Tested as a pure function rather than by assigning `process.env`, because `env`
 * is a snapshot taken at module load - `createEnv` reads `process.env` once, so a
 * test that sets it afterwards would keep passing whatever the rule said.
 */

describe('transcriptionConfigured', () => {
  it('is false when neither is set, which is production today', () => {
    expect(transcriptionConfigured(undefined, undefined)).toBe(false);
  });

  it('is false with a key but no base URL', () => {
    expect(transcriptionConfigured('sk-test', undefined)).toBe(false);
  });

  it('is false with a base URL but no key', () => {
    expect(transcriptionConfigured(undefined, 'https://api.example.test/v1')).toBe(false);
  });

  it('is false when either value is an empty string', () => {
    /**
     * An env var set to nothing is the shape a half-finished deploy produces. The
     * env schema maps empty strings to undefined, but this rule is also reachable
     * from a caller that did not go through the schema, so it does not rely on
     * that.
     */
    expect(transcriptionConfigured('', 'https://api.example.test/v1')).toBe(false);
    expect(transcriptionConfigured('sk-test', '')).toBe(false);
  });

  it('is true only with both set', () => {
    expect(transcriptionConfigured('sk-test', 'https://api.example.test/v1')).toBe(true);
  });
});
