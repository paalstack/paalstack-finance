#!/usr/bin/env tsx
/**
 * Scores recognition (WER) and extraction together, from real audio.
 *
 *   python3 scripts/asr_transcribe.py --dir voice-recordings --out /tmp/asr.json
 *   pnpm voice:asr-eval --asr=/tmp/asr.json
 *
 * Two numbers come out and they are kept apart on purpose:
 *
 *   ASR WER      did the machine hear the right words?
 *   extraction   given those words, did it get the transaction right?
 *
 * The reference transcript is the line the speaker was asked to read. That is
 * why the recording pack exists: it turns "how accurate is voice?" into an
 * arithmetic question instead of a judgement call.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { categoryLabels, extractVoiceTransaction } from '../src/lib/voice/extract';
import { guardExtraction } from '../src/lib/voice/guard';
import { voiceExtractionSchema } from '../src/lib/voice/schema';
import { isSupportedLanguage } from '../src/lib/voice/scope';
import { buildReport, formatReport, scoreCase, type ScoredCase } from '../src/lib/voice/scorer';
import { summariseWer } from '../src/lib/voice/wer';

import type { VoiceExtraction } from '../src/lib/voice/schema';

type ExpectedExtraction = Omit<VoiceExtraction, 'original_transcript' | 'normalised_text'>;

type Prompt = {
  id: string;
  language: string;
  condition: string;
  say: string;
  expected: ExpectedExtraction;
};

type PromptsFile = { referenceDate: string; prompts: Prompt[] };

type AsrRow = { text: string; language: string; duration: number };

type Options = {
  dir: string;
  asr: string;
  concurrency: number;
  filter: string | null;
  skipExtraction: boolean;
};

const parseArgs = (argv: string[]): Options => {
  const options: Options = {
    dir: 'voice-recordings',
    asr: '/tmp/asr.json',
    concurrency: 2,
    filter: null,
    skipExtraction: false,
  };
  for (const arg of argv) {
    if (arg.startsWith('--dir=')) options.dir = arg.slice('--dir='.length);
    else if (arg.startsWith('--asr=')) options.asr = arg.slice('--asr='.length);
    else if (arg.startsWith('--concurrency='))
      options.concurrency = Math.max(1, Number(arg.slice('--concurrency='.length)));
    else if (arg.startsWith('--filter=')) options.filter = arg.slice('--filter='.length);
    else if (arg === '--skip-extraction') options.skipExtraction = true;
    else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
};

const mapWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> => {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

const pct = (value: number): string => `${(value * 100).toFixed(1)}%`;

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));

  const promptsPath = join(options.dir, 'prompts.json');
  if (!existsSync(promptsPath)) {
    console.error(`missing ${promptsPath}. Run: pnpm voice:record-scaffold`);
    process.exit(2);
  }
  if (!existsSync(options.asr)) {
    console.error(`missing ${options.asr}. Run:\n  python3 scripts/asr_transcribe.py`);
    process.exit(2);
  }

  const { referenceDate, prompts } = JSON.parse(readFileSync(promptsPath, 'utf8')) as PromptsFile;
  const asr = JSON.parse(readFileSync(options.asr, 'utf8')) as Record<string, AsrRow>;

  /**
   * Scope filter: Tamil and English only. A Hindi or Telugu line in an older
   * prompt file would otherwise appear in the breakdown and drag the headline
   * down on a language the product does not sell.
   */
  const deferred = prompts.filter((prompt) => !isSupportedLanguage(prompt.language));
  const paired = prompts
    .filter(
      (prompt) =>
        isSupportedLanguage(prompt.language) &&
        (options.filter === null || prompt.id.startsWith(options.filter)) &&
        asr[prompt.id]
    )
    .map((prompt) => ({ prompt, heard: asr[prompt.id] as AsrRow }));

  if (deferred.length > 0) {
    console.log(
      `scope: ${paired.length} in-scope cases ` +
        `(${deferred.length} deferred-language prompt(s) skipped)\n`
    );
  }

  if (paired.length === 0) {
    console.error('no overlap between the prompt ids and the ASR output');
    process.exit(2);
  }

  // ---------------------------------------------------------------- ASR half
  const werRows = paired.map(({ prompt, heard }) => ({
    id: prompt.id,
    reference: prompt.say,
    hypothesis: heard.text,
  }));
  const wer = summariseWer(werRows);

  console.log('=== recognition ===');
  console.log(`files:           ${wer.files}`);
  console.log(`mean WER:        ${pct(wer.meanWer)}`);
  console.log(
    `mean WER (digits masked): ${pct(wer.meanMaskedWer)}  (gap = number formatting, not mishearing)`
  );
  console.log(
    `mean WER (scripts compared literally): ${pct(wer.meanLiteralWer)}  ` +
      `(gap from the phonetic number = right words, different script)`
  );
  console.log(`median WER:      ${pct(wer.medianWer)}`);
  console.log(`exact matches:   ${wer.exactMatches}/${wer.files}`);
  console.log(`numbers intact:  ${wer.numbersIntact}/${wer.files}  (the field that must survive)`);

  const worstFirst = wer.worst[0];
  if (worstFirst && worstFirst.wer > 0) {
    console.log('');
    console.log('worst recognition:');
    for (const row of wer.worst) {
      if (row.wer === 0) continue;
      console.log(`  ${row.id}  WER ${pct(row.wer)}`);
      console.log(`    said:  ${row.reference}`);
      console.log(`    heard: ${row.hypothesis}`);
    }
  }

  // Language detection accuracy is its own failure mode: whisper labelling
  // Tanglish as Hindi means the extractor gets the wrong language hint.
  const languageHits = paired.filter(({ prompt, heard }) => {
    const expected = prompt.language === 'mixed' ? 'mixed' : prompt.language;
    return expected === 'mixed' ? true : heard.language === expected;
  }).length;
  console.log(`language match:  ${languageHits}/${paired.length}`);

  if (options.skipExtraction) {
    console.log('\n(--skip-extraction: stopping after the recognition half)');
    return;
  }

  // --------------------------------------------------------- extraction half
  let completed = 0;
  const scored: ScoredCase[] = await mapWithConcurrency(
    paired,
    options.concurrency,
    async ({ prompt, heard }) => {
      const result = await extractVoiceTransaction({
        utterance: heard.text,
        referenceDate,
        categories: [...categoryLabels],
      });

      const row = scoreCase(
        {
          id: prompt.id,
          utterance: heard.text,
          referenceDate,
          expected: {
            ...prompt.expected,
            original_transcript: heard.text,
            normalised_text: prompt.say,
          } satisfies VoiceExtraction,
        },
        result.raw
      );

      completed += 1;
      console.log(
        `[${String(completed).padStart(2)}/${paired.length}] ${row.usable ? 'ok  ' : 'MISS'} ${prompt.id}${
          result.error ? `  (${result.error.slice(0, 90)})` : ''
        }`
      );
      // A provider failure is a transport problem, not a model error. Excluded
      // from the score so the number reflects the extractor.
      if (result.error) {
        return {
          ...row,
          usable: false,
          errored: true,
          error: result.error.slice(0, 300),
          parseError: result.error.slice(0, 300),
        };
      }
      return row;
    }
  );

  const erroredRows = scored.filter((row) => row.errored);
  if (erroredRows.length > 0) {
    console.log(
      `\n${erroredRows.length} case(s) never got a response and are excluded: ${erroredRows
        .map((row) => row.id)
        .join(', ')}`
    );
  }
  const report = buildReport(
    scored.filter((row) => !row.errored),
    paired.map(({ prompt }) => ({
      id: prompt.id,
      utterance: '',
      referenceDate,
      expected: {
        ...prompt.expected,
        original_transcript: '',
        normalised_text: '',
      },
    }))
  );
  console.log('');
  console.log('=== extraction (from what was actually heard) ===');
  console.log(formatReport(report));

  // ------------------------------------------------- per-condition breakdown
  const byCondition = new Map<string, { total: number; usable: number; werSum: number }>();
  for (const [index, row] of scored.entries()) {
    const entry = paired[index];
    if (!entry) continue;
    const bucket = byCondition.get(entry.prompt.condition) ?? { total: 0, usable: 0, werSum: 0 };
    bucket.total += 1;
    if (row.usable) bucket.usable += 1;
    const werRow = werRows[index];
    if (werRow) bucket.werSum += summariseWer([werRow]).meanWer;
    byCondition.set(entry.prompt.condition, bucket);
  }

  /**
   * What the guard would actually let reach the ledger.
   *
   * The extraction score measures the model. This measures the model plus the
   * guard, which is the only thing that matters: an amount the speaker never
   * said is a defect whether or not the model was confident about it.
   */
  let unsafeWrites = 0;
  let asked = 0;
  let written = 0;
  const unsafeIds: string[] = [];
  for (const [index, row] of scored.entries()) {
    const entry = paired[index];
    if (!entry) continue;
    const parsed = voiceExtractionSchema.safeParse(row.actual);
    if (!parsed.success) continue;

    const decision = guardExtraction({
      utterance: entry.heard.text,
      extraction: parsed.data,
      today: referenceDate,
    });

    const shouldNotWrite =
      entry.prompt.expected.is_transaction === false ||
      entry.prompt.expected.amount === null ||
      entry.prompt.expected.type === null;

    if (decision.action === 'write') {
      written += 1;
      // The amount the speaker said, versus the amount about to be posted.
      const said = entry.prompt.expected.amount;
      const posted = parsed.data.amount;

      /**
       * A read-back is only a safety net if it actually happens, and it is only
       * useful when the user can catch the error from the spoken line. The
       * first real recording proved the distinction: "I received 50,000 rupees
       * as salary" posted as 5,000 with no read-back, because 5,000 sat under
       * the old 10,000 threshold. That is an unsafe write.
       *
       * So a mismatch counts as safe only when the guard asked for a read-back.
       * Otherwise it is silent corruption and is reported as such.
       */
      const readBack = decision.warnings.some((warning) => warning.includes('Read back'));
      const mismatch = said !== null && posted !== null && Math.abs(said - posted) > 0.01;

      if (shouldNotWrite || (mismatch && !readBack)) {
        unsafeWrites += 1;
        unsafeIds.push(entry.prompt.id);
      }
    } else {
      asked += 1;
    }
  }

  console.log('');
  console.log('=== guard (what reaches the ledger) ===');
  console.log(`would write:    ${written}`);
  console.log(`would ask:      ${asked}`);
  console.log(`UNSAFE WRITES:  ${unsafeWrites}${unsafeWrites ? ` (${unsafeIds.join(', ')})` : ''}`);

  const artifactDir = join(options.dir, 'runs');
  mkdirSync(artifactDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifactPath = join(artifactDir, `asr-${stamp}.json`);
  writeFileSync(
    artifactPath,
    JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        asr: options.asr,
        wer,
        report: { ...report, failures: report.failures.map((row) => row.id) },
        guard: { written, asked, unsafeWrites, unsafeIds },
        cases: scored.map((row, index) => ({
          ...row,
          condition: paired[index]?.prompt.condition,
          said: paired[index]?.prompt.say,
        })),
      },
      null,
      2
    )
  );

  console.log('');
  console.log('by condition (the outdoor number is the product):');
  for (const [condition, bucket] of [...byCondition.entries()].sort()) {
    const usable = bucket.total === 0 ? 0 : bucket.usable / bucket.total;
    const meanWer = bucket.total === 0 ? 0 : bucket.werSum / bucket.total;
    console.log(
      `  ${condition.padEnd(12)} extraction ${pct(usable).padStart(6)}  recognition WER ${pct(meanWer).padStart(6)}  (${bucket.usable}/${bucket.total})`
    );
  }

  console.log(`\nartifact: ${artifactPath}`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
