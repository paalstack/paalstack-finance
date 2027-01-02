// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

/**
 * The verdict generator, tested where it can be tested without a database.
 *
 * The parts worth asserting are the ones that decide what a user reads:
 *
 *   - `parseVerdictJson` tolerates what models actually emit (fenced blocks, prose
 *     around the object) and returns null for what it cannot read, so a malformed
 *     reply falls back rather than throwing.
 *   - `weekStartFor` puts a date in the right Monday, which is the key the unique
 *     index uses. A wrong week start is a duplicate verdict every week.
 */

const { parseVerdictJson, weekStartFor } = await import('./verdict-generator');

describe('weekStartFor', () => {
  it('returns the same day for a Monday', () => {
    // 2027-01-04 is a Monday.
    expect(weekStartFor('2027-01-04')).toBe('2027-01-04');
  });

  it('walks back to Monday from mid-week', () => {
    // 2027-01-02 is a Saturday.
    expect(weekStartFor('2027-01-02')).toBe('2026-12-28');
    expect(weekStartFor('2027-01-06')).toBe('2027-01-04');
  });

  it('puts a Sunday in the week that just ended, not the next one', () => {
    // 2027-01-03 is a Sunday and belongs to the week starting 2026-12-28.
    expect(weekStartFor('2027-01-03')).toBe('2026-12-28');
  });

  it('crosses a month and a year boundary', () => {
    expect(weekStartFor('2027-01-01')).toBe('2026-12-28');
  });
});

describe('parseVerdictJson', () => {
  it('reads a plain object', () => {
    const parsed = parseVerdictJson(
      JSON.stringify({ headline: 'Covered', body: 'You have 1,428 a day.', nextAction: 'Nothing' })
    );

    expect(parsed?.headline).toBe('Covered');
    expect(parsed?.body).toBe('You have 1,428 a day.');
    expect(parsed?.nextAction).toBe('Nothing');
  });

  it('reads through a fenced block, which models add anyway', () => {
    const parsed = parseVerdictJson('```json\n{"headline":"A","body":"B"}\n```');
    expect(parsed?.headline).toBe('A');
  });

  it('reads an object wrapped in prose', () => {
    const parsed = parseVerdictJson(
      'Here is the verdict:\n{"headline":"A","body":"B"}\nHope that helps.'
    );
    expect(parsed?.headline).toBe('A');
  });

  it('returns null rather than throwing on unparseable text', () => {
    expect(parseVerdictJson('not json at all')).toBeNull();
    expect(parseVerdictJson('')).toBeNull();
    expect(parseVerdictJson('{ broken')).toBeNull();
  });

  it('rejects a headline with no body, which is a headline about nothing', () => {
    expect(parseVerdictJson('{"headline":"A"}')).toBeNull();
    expect(parseVerdictJson('{"headline":"A","body":"  "}')).toBeNull();
  });

  it('rejects a non-string field instead of stringifying it', () => {
    expect(parseVerdictJson('{"headline":{"a":1},"body":"B"}')).toBeNull();
  });

  it('tolerates a missing nextAction', () => {
    const parsed = parseVerdictJson('{"headline":"A","body":"B"}');
    expect(parsed?.nextAction).toBeNull();
  });
});

describe('the guardrail path', () => {
  it('falls back to deterministic text when the model is not configured', async () => {
    vi.resetModules();
    vi.doMock('@/lib/ai/provider', () => ({
      isAiEnabled: () => false,
      getAiModel: () => {
        throw new Error('should not be called');
      },
    }));

    const { acceptVerdict, deterministicVerdict } = await import('./verdict');
    const { buildVerdictFacts } = await import('./verdict');
    const { buildForecast } = await import('./forecast');
    const { detectBounceRisk } = await import('./bounce-risk');
    const { chooseNextAction } = await import('./next-action');

    const forecast = buildForecast({
      today: '2027-01-02',
      startingBalance: 5_000_000,
      currency: 'INR',
      obligations: [],
      credits: [],
      dailySpend: 0,
      horizonDays: 10,
    });

    const risks = detectBounceRisk({ forecast, today: '2027-01-02' });
    const action = chooseNextAction({
      currency: 'INR',
      forecast,
      risks,
      safeToSpend: forecast.safeToSpend,
      spentToday: 0,
    });

    const facts = buildVerdictFacts({
      currency: 'INR',
      today: '2027-01-02',
      weekStart: '2026-12-28',
      forecast,
      risks,
      action,
      spentLastWeek: 0,
      leak: null,
      costliestLoan: null,
    });

    expect(acceptVerdict({ facts, candidate: null })).toEqual(deterministicVerdict(facts));

    vi.doUnmock('@/lib/ai/provider');
  });
});
