#!/usr/bin/env tsx
/**
 * Scores the real recordings once transcripts exist.
 *
 *   pnpm voice:record-scaffold        # create prompts.json + transcripts.json
 *   pnpm voice:record-eval            # score whatever has been transcribed
 *   pnpm voice:record-eval --dry      # provider-free self-check
 *
 * Reads voice-recordings/prompts.json (the known correct extraction, because the
 * speaker read a fixed line) and voice-recordings/transcripts.json (what the
 * recogniser heard). Runs the extractor on the transcript and scores it.
 *
 * A transcript of `null` is an ASR failure and is reported separately, never
 * silently skipped: the whole point of recording on a scooter is to find out how
 * often that happens.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { categoryLabels, echoExtractor, extractVoiceTransaction } from '../src/lib/voice/extract';
import { guardExtraction } from '../src/lib/voice/guard';
import { isSupportedLanguage } from '../src/lib/voice/scope';
import { buildReport, formatReport, scoreCase, type ScoredCase } from '../src/lib/voice/scorer';

import type { ExpectedExtraction } from './voice-record-scaffold';
import type { VoiceExtraction } from '../src/lib/voice/schema';

/** Extensions any recorder or converter might produce for one line. */
const AUDIO_EXTS = ['.wav', '.m4a', '.ogg', '.opus', '.mp3', '.webm', '.aac', '.flac'];

type Prompt = {
  id: string;
  language: string;
  condition: string;
  say: string;
  expected: ExpectedExtraction;
};

type PromptsFile = { referenceDate: string; prompts: Prompt[] };

type Options = { dir: string; dry: boolean; concurrency: number; filter: string | null };

const parseArgs = (argv: string[]): Options => {
  const options: Options = { dir: 'voice-recordings', dry: false, concurrency: 2, filter: null };
  for (const arg of argv) {
    if (arg === '--dry') options.dry = true;
    else if (arg.startsWith('--dir=')) options.dir = arg.slice('--dir='.length);
    else if (arg.startsWith('--concurrency='))
      options.concurrency = Math.max(1, Number(arg.slice('--concurrency='.length)));
    else if (arg.startsWith('--filter=')) options.filter = arg.slice('--filter='.length);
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

const main = async (): Promise<void> => {
  const options = parseArgs(process.argv.slice(2));
  const promptsPath = join(options.dir, 'prompts.json');
  const transcriptsPath = join(options.dir, 'transcripts.json');

  if (!existsSync(promptsPath)) {
    console.error(`missing ${promptsPath}. Run: pnpm voice:record-scaffold`);
    process.exit(2);
  }
  if (!existsSync(transcriptsPath)) {
    console.error(`missing ${transcriptsPath}. Run: pnpm voice:record-scaffold, then transcribe.`);
    process.exit(2);
  }

  const { referenceDate, prompts } = JSON.parse(readFileSync(promptsPath, 'utf8')) as PromptsFile;
  const transcripts = JSON.parse(readFileSync(transcriptsPath, 'utf8')) as Record<
    string,
    string | null
  >;

  /**
   * Scope filter, same rule as the text eval: Tamil and English only. A prompt
   * in a deferred language is skipped and counted, never silently scored, so a
   * stale prompt file cannot inflate or deflate the headline.
   */
  const inScope = prompts.filter((prompt) => isSupportedLanguage(prompt.language));
  const deferred = prompts.length - inScope.length;

  const selected = inScope.filter(
    (prompt) => options.filter === null || prompt.id.startsWith(options.filter)
  );

  const transcribed: { prompt: Prompt; transcript: string }[] = [];
  const missingAudio: string[] = [];
  const asrFailures: string[] = [];

  for (const prompt of selected) {
    const transcript = transcripts[prompt.id];
    if (transcript === null || transcript === undefined) {
      // Distinguish "not recorded yet" from "recorded but unintelligible":
      // a null is an ASR failure only if the audio file exists.
      //
      // The extension matters. This used to test `audio/<id>` with no suffix, and
      // `voice-ingest.py` writes `<id>.wav`, so every unintelligible recording
      // would have been counted as "not recorded" and quietly dropped out of the
      // denominator instead of counting against the number. Checking the
      // directory prefix covers whichever extension the recorder produced.
      const prefix = join(options.dir, 'audio', prompt.id);
      const recorded = AUDIO_EXTS.some((ext) => existsSync(`${prefix}${ext}`));
      if (recorded) asrFailures.push(prompt.id);
      else missingAudio.push(prompt.id);
      continue;
    }
    if (transcript.trim() === '') {
      asrFailures.push(prompt.id);
      continue;
    }
    transcribed.push({ prompt, transcript });
  }

  console.log(`voice recordings — ${options.dry ? 'dry' : 'live'} extractor`);
  console.log(`directory: ${options.dir}`);
  console.log(
    `prompts: ${selected.length}${deferred ? ` (+${deferred} deferred-language skipped)` : ''}`
  );
  console.log(`transcribed: ${transcribed.length}`);
  console.log(`not recorded yet: ${missingAudio.length}`);
  console.log(`unintelligible (counts as ASR failure): ${asrFailures.length}`);
  console.log('');

  if (transcribed.length === 0) {
    console.log('nothing transcribed yet. Record into audio/, then fill transcripts.json.');
    process.exit(0);
  }

  let completed = 0;
  const scored: ScoredCase[] = await mapWithConcurrency(
    transcribed,
    options.dry ? transcribed.length : options.concurrency,
    async ({ prompt, transcript }) => {
      // The transcript is the input now, not the original line: the extractor
      // must work from what was actually heard.
      const result = options.dry
        ? echoExtractor(prompt.expected)
        : await extractVoiceTransaction({
            utterance: transcript,
            referenceDate,
            categories: [...categoryLabels],
          });

      const row = scoreCase(
        {
          id: prompt.id,
          utterance: transcript,
          referenceDate,
          // The two transcript-derived fields are filled from what was heard,
          // which is what the extractor had to work from.
          expected: {
            ...prompt.expected,
            original_transcript: transcript,
            normalised_text: prompt.say,
          } satisfies VoiceExtraction,
        },
        result.raw
      );

      completed += 1;
      console.log(
        `[${String(completed).padStart(2)}/${transcribed.length}] ${row.usable ? 'ok  ' : 'MISS'} ${prompt.id}${
          result.error ? `  (${result.error.slice(0, 100)})` : ''
        }`
      );
      return result.error && !row.parseError
        ? { ...row, parseError: result.error.slice(0, 200) }
        : row;
    }
  );

  const report = buildReport(scored);
  console.log('');
  console.log(formatReport(report));

  /**
   * Guard replay: what would actually reach the ledger.
   *
   * Two distinct failures, both counted, because they are different bugs:
   *
   *   silent-write  a line the speaker did not make a clear transaction of was
   *                 written anyway. This is what the first version counted.
   *   wrong-amount  the guard wrote, and the amount it wrote is not the amount
   *                 that was spoken. This is the failure the guard exists for
   *                 and the first version could not see it: it compared the
   *                 decision against the *prompt*, never the written figure
   *                 against the spoken one, so "Petrol 250" transcribed as
   *                 "29 ruba" and written as 29 scored zero unsafe writes.
   *
   * The reference amount is the prompt's expected amount, which is known because
   * the speaker read a fixed line.
   */
  let unsafe = 0;
  let wrongAmount = 0;
  for (const [index, row] of scored.entries()) {
    const entry = transcribed[index];
    if (!entry || !row.actual) continue;
    const decision = guardExtraction({
      utterance: entry.transcript,
      extraction: row.actual,
      today: referenceDate,
    });

    const shouldHaveAsked =
      entry.prompt.expected.is_transaction === false ||
      entry.prompt.expected.amount === null ||
      entry.prompt.expected.type === null;

    if (decision.action !== 'write') continue;

    if (shouldHaveAsked) {
      unsafe += 1;
      console.log(`UNSAFE WRITE: ${row.id} — wrote something that should have been a question`);
      continue;
    }

    const referenceAmount = entry.prompt.expected.amount;
    const written = decision.transaction.amount;
    if (
      referenceAmount !== null &&
      written !== null &&
      Math.abs(written - referenceAmount) > 0.005
    ) {
      wrongAmount += 1;
      console.log(
        `WRONG AMOUNT: ${row.id} — said ${referenceAmount}, wrote ${written} (${entry.transcript})`
      );
    }
  }

  // Per-condition breakdown: the number that decides whether this works
  // outdoors, which is where people actually record.
  const byCondition = new Map<string, { total: number; usable: number }>();
  for (const [index, row] of scored.entries()) {
    const condition = transcribed[index]?.prompt.condition ?? 'unknown';
    const bucket = byCondition.get(condition) ?? { total: 0, usable: 0 };
    bucket.total += 1;
    if (row.usable) bucket.usable += 1;
    byCondition.set(condition, bucket);
  }

  console.log('');
  console.log('by condition:');
  for (const [condition, bucket] of [...byCondition.entries()].sort()) {
    const rate = bucket.total === 0 ? 0 : (bucket.usable / bucket.total) * 100;
    console.log(
      `  ${condition.padEnd(12)} ${rate.toFixed(1).padStart(5)}%  ${bucket.usable}/${bucket.total}`
    );
  }

  console.log('');
  console.log(`unsafe writes: ${unsafe}  (silent write where a question was needed)`);
  console.log(`wrong amounts: ${wrongAmount}  (wrote an amount that was not the one spoken)`);
  console.log(
    `asr failures:  ${asrFailures.length}${asrFailures.length ? ` (${asrFailures.join(', ')})` : ''}`
  );

  mkdirSync(join(options.dir, 'runs'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const artifact = join(options.dir, 'runs', `${options.dry ? 'dry' : 'live'}-${stamp}.json`);
  writeFileSync(
    artifact,
    JSON.stringify(
      {
        ranAt: new Date().toISOString(),
        mode: options.dry ? 'dry' : 'live',
        report: { ...report, failures: report.failures.map((row) => row.id) },
        asrFailures,
        missingAudio,
        unsafeWrites: unsafe,
        wrongAmounts: wrongAmount,
        byCondition: Object.fromEntries(byCondition),
        cases: scored,
      },
      null,
      2
    )
  );
  console.log(`artifact: ${artifact}`);

  if (options.dry && report.usable !== report.cases) {
    console.error('\ndry run must score 100%; the scorer or schema is inconsistent');
    process.exit(1);
  }
  if (unsafe > 0 || wrongAmount > 0) process.exit(1);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
