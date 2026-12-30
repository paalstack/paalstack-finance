#!/usr/bin/env tsx
/**
 * Voice extraction eval runner.
 *
 *   pnpm voice:eval --dry              # no API key: proves the harness works
 *   pnpm voice:eval                    # real extractor, full set
 *   pnpm voice:eval --filter=ta-       # only Tamil cases
 *   pnpm voice:eval --limit=5          # first five
 *   pnpm voice:eval --concurrency=2    # parallel requests
 *
 * Writes a JSON artifact to .voice-eval/ so runs can be compared over time.
 * The headline number is "usable": every critical field correct AND the
 * clarification decision correct.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { evalCases } from '../src/lib/voice/eval-cases';
import { categoryLabels, echoExtractor, extractVoiceTransaction } from '../src/lib/voice/extract';
import { isSupportedLanguage, languageLabel, supportedLanguages } from '../src/lib/voice/scope';
import { buildReport, formatReport, scoreCase, type ScoredCase } from '../src/lib/voice/scorer';

type Options = {
  dry: boolean;
  filter: string | null;
  limit: number | null;
  concurrency: number;
  outDir: string;
  /** Include Hindi and Telugu, which the product does not support yet. */
  allLanguages: boolean;
};

const parseArgs = (argv: string[]): Options => {
  const options: Options = {
    dry: false,
    filter: null,
    limit: null,
    concurrency: 2,
    outDir: '.voice-eval',
    allLanguages: false,
  };

  for (const arg of argv) {
    if (arg === '--dry') options.dry = true;
    else if (arg.startsWith('--filter=')) options.filter = arg.slice('--filter='.length);
    else if (arg.startsWith('--limit=')) options.limit = Number(arg.slice('--limit='.length));
    else if (arg.startsWith('--concurrency='))
      options.concurrency = Math.max(1, Number(arg.slice('--concurrency='.length)));
    else if (arg.startsWith('--out=')) options.outDir = arg.slice('--out='.length);
    else if (arg === '--help' || arg === '-h') {
      console.log(
        'usage: pnpm voice:eval [--dry] [--all-languages] [--filter=<id-prefix>] [--limit=N] [--concurrency=N]'
      );
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }

  return options;
};

/** Runs tasks with a fixed number in flight, preserving input order. */
const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T, index);
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));

  /**
   * Scope filter. Tamil and English only, per the owner's instruction on
   * 2026-12-30: Hindi and Telugu cases are kept in the corpus but excluded from
   * the headline, because a number he cannot act on is not a measurement.
   */
  const selected = evalCases.filter((testCase) => {
    if (options.filter !== null && !testCase.id.startsWith(options.filter)) return false;
    if (options.allLanguages) return true;
    return isSupportedLanguage(testCase.expected.language);
  });
  const cases = options.limit === null ? selected : selected.slice(0, options.limit);

  if (cases.length === 0) {
    console.error(`no cases matched filter ${JSON.stringify(options.filter)}`);
    process.exit(2);
  }

  const mode = options.dry ? 'dry (echo extractor)' : 'live (configured AI provider)';
  const scope = options.allLanguages
    ? 'all languages'
    : `in scope: ${supportedLanguages.map(languageLabel).join(', ')}`;
  console.log(`voice extraction eval — ${mode}`);
  console.log(`scope: ${scope}`);
  console.log(`cases: ${cases.length}, concurrency: ${options.concurrency}\n`);

  let completed = 0;
  const scored: ScoredCase[] = await mapWithConcurrency(
    cases,
    options.dry ? cases.length : options.concurrency,
    async (testCase) => {
      const result = options.dry
        ? echoExtractor(testCase.expected)
        : await extractVoiceTransaction({
            utterance: testCase.utterance,
            referenceDate: testCase.referenceDate,
            categories: [...categoryLabels],
          });

      const row = scoreCase(testCase, result.raw);
      completed += 1;

      /**
       * A provider failure is not a model failure.
       *
       * The first scoped run scored 85.7% with two cases failing as
       * "expected object, received null" - the request never returned a
       * payload. Counting that as an extraction error understates the model and
       * sends you tuning a prompt for a transport problem. These are recorded
       * as `errored` and excluded from the headline, then reported separately
       * so a run with many of them is obviously untrustworthy rather than
       * quietly pessimistic.
       */
      const errored = Boolean(result.error);
      const status = (): string => {
        if (errored) return 'ERR ';
        return row.usable ? 'ok  ' : 'MISS';
      };
      const mark = status();
      console.log(
        `[${String(completed).padStart(2)}/${cases.length}] ${mark} ${testCase.id}${
          result.error ? `  (${result.error.slice(0, 120)})` : ''
        }`
      );

      return {
        ...row,
        usable: errored ? false : row.usable,
        errored,
        error: result.error?.slice(0, 300),
        parseError: errored ? result.error?.slice(0, 300) : row.parseError,
      };
    }
  );

  const scoredOk = scored.filter((row) => !row.errored);
  const errored = scored.filter((row) => row.errored);

  const report = buildReport(scoredOk, cases);

  if (errored.length > 0) {
    console.log(
      `\n${errored.length} case(s) never got a response from the provider and are ` +
        `excluded from the score: ${errored.map((row) => row.id).join(', ')}`
    );
  }

  console.log(`\n${formatReport(report)}`);

  mkdirSync(options.outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactPath = join(options.outDir, `${options.dry ? 'dry' : 'live'}-${stamp}.json`);
  writeFileSync(
    artifactPath,
    JSON.stringify(
      {
        mode: options.dry ? 'dry' : 'live',
        ranAt: new Date().toISOString(),
        options,
        report: { ...report, failures: report.failures.map((f) => f.id) },
        cases: scored,
      },
      null,
      2
    )
  );

  console.log(`\nartifact: ${artifactPath}`);
  console.log(`headline: ${report.headline}`);

  // A dry run that is not 100% means the harness is broken, so fail loudly.
  if (options.dry && report.usable !== report.cases) {
    console.error('\ndry run must score 100%; the scorer or schema is inconsistent');
    process.exit(1);
  }
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
