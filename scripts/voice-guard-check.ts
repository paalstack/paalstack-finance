#!/usr/bin/env tsx
/**
 * Replays the guard over a saved eval artifact.
 *
 * The eval measures the model. This measures the model plus the guard, which is
 * what actually reaches the ledger. A case that the model got wrong but the
 * guard caught is a safe case, and the difference between the two numbers is
 * the value of the guard.
 *
 *   pnpm voice:guard-check                      # newest artifact
 *   pnpm voice:guard-check --artifact=.voice-eval/live-....json
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { evalCases } from '../src/lib/voice/eval-cases';
import { guardExtraction, type GuardDecision } from '../src/lib/voice/guard';
import { voiceExtractionSchema } from '../src/lib/voice/schema';
import { isSupportedLanguage } from '../src/lib/voice/scope';

type Args = { artifact: string | null; dir: string; allLanguages: boolean };

const parseArgs = (argv: string[]): Args => {
  const args: Args = { artifact: null, dir: '.voice-eval', allLanguages: false };
  for (const arg of argv) {
    if (arg.startsWith('--artifact=')) args.artifact = arg.slice('--artifact='.length);
    else if (arg.startsWith('--dir=')) args.dir = arg.slice('--dir='.length);
    else if (arg === '--all-languages') args.allLanguages = true;
  }
  return args;
};

const newestArtifact = (dir: string): string => {
  const files = readdirSync(dir)
    .filter((name) => name.startsWith('live-') && name.endsWith('.json'))
    .sort();
  const newest = files[files.length - 1];
  if (!newest) throw new Error(`no live-*.json artifact in ${dir}; run pnpm voice:eval first`);
  return join(dir, newest);
};

const describe = (decision: GuardDecision): string => {
  switch (decision.action) {
    case 'write':
      return `write (${decision.warnings.length} warning${decision.warnings.length === 1 ? '' : 's'})`;
    case 'ask':
      return `ask:${decision.reason}`;
    case 'reject':
      return `reject:${decision.reason}`;
  }
};

const main = (): void => {
  const args = parseArgs(process.argv.slice(2));
  const artifactPath = args.artifact ?? newestArtifact(args.dir);
  const artifact = JSON.parse(readFileSync(artifactPath, 'utf8')) as {
    cases: { id: string; actual?: unknown }[];
  };

  const casesById = new Map(evalCases.map((testCase) => [testCase.id, testCase]));

  let wouldWrite = 0;
  let wouldAsk = 0;
  let wouldReject = 0;
  let deferred = 0;
  const unsafeWrites: string[] = [];
  const wrongRejects: string[] = [];

  console.log(`artifact: ${artifactPath}\n`);

  for (const row of artifact.cases) {
    const testCase = casesById.get(row.id);
    if (!testCase) continue;
    // Deferred languages are not in the product, so a wrong decision there is
    // not a defect to fix today. Counted separately rather than silently
    // dropped, so a regression would still be visible.
    if (!args.allLanguages && !isSupportedLanguage(testCase.expected.language)) {
      deferred += 1;
      continue;
    }

    const parsed = voiceExtractionSchema.safeParse(row.actual);
    if (!parsed.success) {
      console.log(`${row.id.padEnd(8)} unusable extraction (schema)`);
      continue;
    }

    const decision = guardExtraction({
      utterance: testCase.utterance,
      extraction: parsed.data,
      today: testCase.referenceDate,
    });

    if (decision.action === 'write') wouldWrite += 1;
    else if (decision.action === 'ask') wouldAsk += 1;
    else wouldReject += 1;

    /**
     * An unsafe write is the only outcome that matters: the guard allowed a
     * write on a case whose reference answer says the ledger should not have
     * been touched. Those are enumerated in full below.
     */
    const shouldHaveAsked =
      testCase.expected.is_transaction === false ||
      testCase.expected.amount === null ||
      testCase.expected.type === null;
    if (decision.action === 'write' && shouldHaveAsked) {
      unsafeWrites.push(row.id);
    }

    // The reverse: the reference says it is a clean transaction, but the guard
    // blocked it. Annoying rather than dangerous, but worth seeing.
    if (decision.action !== 'write' && testCase.expected.is_transaction && !shouldHaveAsked) {
      wrongRejects.push(row.id);
    }

    console.log(`${row.id.padEnd(8)} ${describe(decision)}`);
  }

  const total = artifact.cases.length;
  console.log('');
  console.log(
    `cases:          ${total - deferred}${deferred ? ` (+${deferred} deferred-language skipped)` : ''}`
  );
  console.log(`would write:    ${wouldWrite}`);
  console.log(`would ask:      ${wouldAsk}`);
  console.log(`would reject:   ${wouldReject}`);
  console.log(
    `UNSAFE WRITES:  ${unsafeWrites.length}${unsafeWrites.length ? ` (${unsafeWrites.join(', ')})` : ''}`
  );
  console.log(
    `wrongly asked:  ${wrongRejects.length}${wrongRejects.length ? ` (${wrongRejects.join(', ')})` : ''}`
  );

  if (unsafeWrites.length > 0) process.exit(1);
};

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
