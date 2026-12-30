#!/usr/bin/env tsx
/**
 * Generates the recording pack.
 *
 * The hard part of a voice eval is labelling: recording 100 utterances is
 * tedious, and hand-writing the correct extraction for each one is worse. This
 * sidesteps both. The pack tells the speaker exactly what to say, so the
 * expected extraction is known before the microphone is switched on. The only
 * thing left for a human is confirming what was actually heard.
 *
 *   pnpm voice:record-scaffold
 *
 * Produces:
 *   voice-recordings/prompts.json      the lines to read, with expected output
 *   voice-recordings/transcripts.json  template to fill from what was heard
 *   voice-recordings/README.md         the protocol
 *
 * Re-running is safe: existing transcripts.json is never overwritten, so a
 * half-finished labelling session survives.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { VoiceExtraction } from '../src/lib/voice/schema';

type Condition = 'quiet' | 'street' | 'vehicle' | 'indoor-tv';

/**
 * The reference answer, minus the two fields that are derived from the
 * transcript rather than known in advance. Leaving them out is deliberate:
 * an empty string in the file would read as "expected empty", and neither is
 * scored anyway.
 */
export type ExpectedExtraction = Omit<VoiceExtraction, 'original_transcript' | 'normalised_text'>;

type Prompt = {
  id: string;
  /** Scope is Tamil and English, with Tanglish as the code-switched case. */
  language: 'ta' | 'en' | 'mixed';
  condition: Condition;
  /** Read this aloud, exactly. */
  say: string;
  /** What a correct extractor must return. */
  expected: ExpectedExtraction;
};

const REF = '2026-12-30';

const base: Omit<ExpectedExtraction, 'amount'> = {
  is_transaction: true,
  needs_clarification: false,
  clarification_question: null,
  language: 'en' as const,
  type: 'expense' as const,
  currency: 'INR' as const,
  date: REF,
  merchant: null,
  item: null,
  payment_method: null,
  category: null,
};

/**
 * 40 prompts: 10 per noise condition, split English / Tamil / Tanglish.
 *
 * Scope is Tamil and English only, on the owner's instruction of 2026-12-30.
 * Hindi and Telugu were dropped from the pack rather than translated badly: he
 * does not speak them, so he cannot record them, and a pack he cannot record is
 * a pack that never produces a number.
 *
 * Ten per condition rather than fifteen, because a batch has to fit in one
 * voice memo that gets transcribed inside a tool call. A batch that cannot be
 * finished is worse than a smaller batch that can.
 */
const prompts: Prompt[] = [
  // ================================================================ quiet
  {
    id: 'r-en-01',
    language: 'en',
    condition: 'quiet',
    say: 'I bought groceries for 500 rupees.',
    expected: { ...base, amount: 500, item: 'groceries', category: 'Groceries' },
  },
  {
    id: 'r-en-02',
    language: 'en',
    condition: 'quiet',
    say: 'I spent 200 rupees on petrol.',
    expected: { ...base, amount: 200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-en-03',
    language: 'en',
    condition: 'quiet',
    say: 'Spent 5k on flight tickets.',
    expected: { ...base, amount: 5000, item: 'flight tickets', category: 'Travel' },
  },
  {
    id: 'r-en-04',
    language: 'en',
    condition: 'quiet',
    say: 'I received 50,000 rupees as salary.',
    expected: { ...base, type: 'income', amount: 50000, item: 'salary', category: 'Salary' },
  },
  {
    id: 'r-ta-01',
    language: 'ta',
    condition: 'quiet',
    say: 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்',
    expected: {
      ...base,
      language: 'ta',
      amount: 500,
      date: '2026-12-29',
      item: 'groceries',
      category: 'Groceries',
    },
  },
  {
    id: 'r-ta-02',
    language: 'ta',
    condition: 'quiet',
    say: 'இருநூறு ரூபாய் பெட்ரோல் போட்டேன்',
    expected: { ...base, language: 'ta', amount: 200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-ta-03',
    language: 'ta',
    condition: 'quiet',
    say: 'ஆயிரத்து ஐந்நூறு ரூபாய் மளிகைக்கு செலவு',
    expected: { ...base, language: 'ta', amount: 1500, item: 'groceries', category: 'Groceries' },
  },
  {
    id: 'r-tan-01',
    language: 'mixed',
    condition: 'quiet',
    say: 'Naan innikku petrol poda 200 ruba kuduthen',
    expected: { ...base, language: 'mixed', amount: 200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-tan-02',
    language: 'mixed',
    condition: 'quiet',
    say: 'Medicine ku 350 ruba spent pannen',
    expected: { ...base, language: 'mixed', amount: 350, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-tan-03',
    language: 'mixed',
    condition: 'quiet',
    say: 'Salary 45000 ruba vandhathu',
    expected: {
      ...base,
      language: 'mixed',
      type: 'income',
      amount: 45000,
      item: 'salary',
      category: 'Salary',
    },
  },

  // =============================================================== street
  {
    id: 'r-en-05',
    language: 'en',
    condition: 'street',
    say: 'I paid 1,200 rupees for the electricity bill.',
    expected: { ...base, amount: 1200, item: 'electricity bill', category: 'Bills' },
  },
  {
    id: 'r-en-06',
    language: 'en',
    condition: 'street',
    say: 'I spent 250 rupees on tea and snacks.',
    expected: { ...base, amount: 250, item: 'tea and snacks', category: 'Food' },
  },
  {
    id: 'r-en-07',
    language: 'en',
    condition: 'street',
    say: 'HDFC home loan EMI 22,000 debited.',
    expected: {
      ...base,
      amount: 22000,
      merchant: 'HDFC',
      item: 'home loan EMI',
      category: 'EMI',
    },
  },
  {
    id: 'r-ta-04',
    language: 'ta',
    condition: 'street',
    say: 'மூவாயிரம் ரூபாய் வீட்டு வாடகை கொடுத்தேன்',
    expected: { ...base, language: 'ta', amount: 3000, item: 'house rent', category: 'Others' },
  },
  {
    id: 'r-ta-05',
    language: 'ta',
    condition: 'street',
    say: 'எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்',
    expected: { ...base, language: 'ta', amount: 800, item: 'electricity bill', category: 'Bills' },
  },
  {
    id: 'r-ta-06',
    language: 'ta',
    condition: 'street',
    say: 'ஆயிரம் ரூபாய் மருந்து வாங்கினேன்',
    expected: { ...base, language: 'ta', amount: 1000, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-ta-13',
    language: 'ta',
    condition: 'street',
    say: 'ஐந்நூறு ரூபாய் காய்கறி வாங்கினேன்',
    expected: { ...base, language: 'ta', amount: 500, item: 'vegetables', category: 'Groceries' },
  },
  {
    id: 'r-tan-04',
    language: 'mixed',
    condition: 'street',
    say: 'Yesterday dinner ku 1500 ruba spend pannen',
    expected: {
      ...base,
      language: 'mixed',
      amount: 1500,
      date: '2026-12-29',
      item: 'dinner',
      category: 'Food',
    },
  },
  {
    id: 'r-tan-05',
    language: 'mixed',
    condition: 'street',
    say: 'Groceries ku 800 ruba selavu aachu',
    expected: { ...base, language: 'mixed', amount: 800, item: 'groceries', category: 'Groceries' },
  },
  {
    id: 'r-tan-06',
    language: 'mixed',
    condition: 'street',
    say: 'Electricity bill ku 1100 ruba pay pannen',
    expected: {
      ...base,
      language: 'mixed',
      amount: 1100,
      item: 'electricity bill',
      category: 'Bills',
    },
  },

  // ============================================================== vehicle
  {
    id: 'r-en-08',
    language: 'en',
    condition: 'vehicle',
    say: 'Paid 450 at Saravana Stores for vegetables.',
    expected: {
      ...base,
      amount: 450,
      merchant: 'Saravana Stores',
      item: 'vegetables',
      category: 'Groceries',
    },
  },
  {
    id: 'r-en-09',
    language: 'en',
    condition: 'vehicle',
    say: 'Gave 50 rupees cash to the auto driver.',
    expected: {
      ...base,
      amount: 50,
      item: 'auto fare',
      payment_method: 'cash',
      category: 'Transport',
    },
  },
  {
    id: 'r-en-10',
    language: 'en',
    condition: 'vehicle',
    say: 'Spent 12,000 rupees on baby diapers.',
    expected: { ...base, amount: 12000, item: 'baby diapers', category: 'Baby' },
  },
  {
    id: 'r-en-14',
    language: 'en',
    condition: 'vehicle',
    say: 'I paid 1,200 rupees for petrol.',
    expected: { ...base, amount: 1200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-ta-07',
    language: 'ta',
    condition: 'vehicle',
    say: 'நூறு ரூபாய் பால் வாங்கினேன்',
    expected: { ...base, language: 'ta', amount: 100, item: 'milk', category: 'Groceries' },
  },
  {
    id: 'r-ta-08',
    language: 'ta',
    condition: 'vehicle',
    say: 'ஐம்பது ரூபாய் ஆட்டோக்கு குடுத்தேன்',
    expected: {
      ...base,
      language: 'ta',
      amount: 50,
      item: 'auto fare',
      category: 'Transport',
    },
  },
  {
    id: 'r-ta-09',
    language: 'ta',
    condition: 'vehicle',
    say: 'ஆயிரத்து இருநூறு ரூபாய் பஸ் டிக்கெட்',
    expected: { ...base, language: 'ta', amount: 1200, item: 'bus ticket', category: 'Travel' },
  },
  {
    id: 'r-tan-07',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Auto ku 60 ruba kuduthen',
    expected: { ...base, language: 'mixed', amount: 60, item: 'auto fare', category: 'Transport' },
  },
  {
    id: 'r-tan-08',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Petrol 250 ruba poten',
    expected: { ...base, language: 'mixed', amount: 250, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-tan-09',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Diapers ku 900 ruba selavu',
    expected: { ...base, language: 'mixed', amount: 900, item: 'diapers', category: 'Baby' },
  },

  // ============================================================ indoor-tv
  {
    id: 'r-en-11',
    language: 'en',
    condition: 'indoor-tv',
    say: 'I spent 1,500 rupees on dinner yesterday.',
    expected: {
      ...base,
      amount: 1500,
      date: '2026-12-29',
      item: 'dinner',
      category: 'Food',
    },
  },
  {
    id: 'r-en-12',
    language: 'en',
    condition: 'indoor-tv',
    say: 'I paid 20 dollars for coffee.',
    expected: { ...base, amount: 20, currency: 'USD', item: 'coffee', category: 'Food' },
  },
  {
    id: 'r-en-13',
    language: 'en',
    condition: 'indoor-tv',
    say: 'Two thousand five hundred rupees for rent.',
    expected: { ...base, amount: 2500, item: 'rent', category: 'Others' },
  },
  {
    id: 'r-ta-10',
    language: 'ta',
    condition: 'indoor-tv',
    say: 'என் சம்பளம் ஐம்பதாயிரம் ரூபாய் வந்தது',
    expected: {
      ...base,
      language: 'ta',
      type: 'income',
      amount: 50000,
      item: 'salary',
      category: 'Salary',
    },
  },
  {
    id: 'r-ta-11',
    language: 'ta',
    condition: 'indoor-tv',
    say: 'இருபத்தைந்தாயிரம் ரூபாய் குழந்தை பிறந்த செலவு',
    expected: { ...base, language: 'ta', amount: 25000, item: 'baby expenses', category: 'Baby' },
  },
  {
    id: 'r-ta-12',
    language: 'ta',
    condition: 'indoor-tv',
    say: 'அம்மாவுக்கு மூவாயிரம் ரூபாய் அனுப்பினேன்',
    expected: { ...base, language: 'ta', amount: 3000, merchant: 'Amma', category: 'Others' },
  },
  {
    id: 'r-en-15',
    language: 'en',
    condition: 'indoor-tv',
    say: 'I got 5,000 rupees from Ramesh.',
    expected: {
      ...base,
      type: 'income',
      amount: 5000,
      merchant: 'Ramesh',
      category: 'Others',
    },
  },
  {
    id: 'r-tan-10',
    language: 'mixed',
    condition: 'indoor-tv',
    say: 'Amma ku 3000 ruba anuppunen',
    expected: { ...base, language: 'mixed', amount: 3000, merchant: 'Amma', category: 'Others' },
  },
  {
    id: 'r-tan-11',
    language: 'mixed',
    condition: 'indoor-tv',
    say: 'Ramesh kitta 5000 ruba vanginen',
    expected: {
      ...base,
      language: 'mixed',
      type: 'income',
      amount: 5000,
      merchant: 'Ramesh',
      category: 'Others',
    },
  },
  {
    id: 'r-tan-12',
    language: 'mixed',
    condition: 'indoor-tv',
    say: 'Lunch ku 180 ruba',
    expected: { ...base, language: 'mixed', amount: 180, item: 'lunch', category: 'Food' },
  },
];

const buildReadme = (count: number): string => `# Voice recording pack

${count} lines, ten per noise condition, in English, Tamil and Tanglish. Read
them out loud, one memo per condition, and the accuracy number stops being a
guess.

Scope is Tamil and English, decided 2026-12-30. Hindi and Telugu were removed
from the pack rather than left in untested: a line the owner cannot read aloud
produces no data, and a blank row in a scoring table looks like a failure when
it is only an absence.

## Why the lines are pre-written

Hand-labelling this many recordings is a day of work and it is where these
exercises usually die. Here the prompt *is* the label: because you read a known
line, the correct extraction is already known. Your only job is confirming what
the recogniser heard.

## Record

1. Read \`prompts.json\`. Each entry has \`say\` — the exact line — and
   \`condition\` — where to be when you say it.
2. Record one memo per condition, ten lines, with a two-second pause between
   each line. Phone voice memo is fine.
3. Don't clean it up, don't re-record a stumble — stumbles are the point.
4. Hand the memo over as-is. The splitter finds the line boundaries from word
   timestamps, so you do not name or cut anything yourself.

Conditions, and why each one earns its place:

| Condition | What to do | What it tests |
| --- | --- | --- |
| \`quiet\` | A silent room | The ceiling. If this isn't near-perfect, nothing else matters. |
| \`street\` | Beside a road, traffic audible | The common case: recording while walking out of a shop. |
| \`vehicle\` | Inside a moving auto, bike or car | Engine noise, wind, the hardest real case. |
| \`indoor-tv\` | TV playing in the same room | Competing speech, which confuses ASR more than noise does. |

Speak at a normal pace. Don't slow down or over-enunciate to help the machine —
that measures a product nobody uses.

## Transcribe

For each recording, write what you actually heard into \`transcripts.json\`:

\`\`\`json
{
  "r-en-01": "I bought groceries for 500 rupees.",
  "r-ta-03": "ஆயிரத்து ஐநூறு ரூபாய் மளிகைக்கு செலவு"
}
\`\`\`

If the recording is unintelligible, write \`null\`. A null counts as an ASR
failure, which is honest. Guessing the words here would hide the failure.

## Score

\`\`\`bash
pnpm voice:record-eval
\`\`\`

Two numbers come back, and they must stay separate:

- **recognition WER** — did the machine hear the right words. Measured with
  faster-whisper large-v3 running locally, so it is the same recogniser every
  time you re-run it.
- **extraction accuracy** — given what was heard, did the extractor get the
  transaction right.

Do not merge them. A single "voice accuracy" figure tells you nothing about
whether to fix the recogniser or the extractor.

Word error rate understates one specific failure: a number heard as a different
number is one word wrong and a wrong balance. Every run also reports how many
files kept every number intact, and the guard refuses to write an amount the
utterance does not support.
`;

const main = (): void => {
  const dir = process.env.VOICE_RECORD_DIR ?? 'voice-recordings';
  mkdirSync(join(dir, 'audio'), { recursive: true });

  writeFileSync(
    join(dir, 'prompts.json'),
    JSON.stringify({ referenceDate: REF, prompts }, null, 2)
  );

  const transcriptsPath = join(dir, 'transcripts.json');
  if (existsSync(transcriptsPath)) {
    console.log(`kept existing ${transcriptsPath} (not overwritten)`);
  } else {
    const template = Object.fromEntries(prompts.map((prompt) => [prompt.id, null]));
    writeFileSync(transcriptsPath, JSON.stringify(template, null, 2));
    console.log(`wrote ${transcriptsPath} (${prompts.length} entries, all null)`);
  }

  writeFileSync(join(dir, 'README.md'), buildReadme(prompts.length));

  const byCondition = prompts.reduce<Record<string, number>>((acc, prompt) => {
    acc[prompt.condition] = (acc[prompt.condition] ?? 0) + 1;
    return acc;
  }, {});

  console.log(`wrote ${dir}/prompts.json (${prompts.length} prompts)`);
  console.log(`wrote ${dir}/README.md`);
  console.log('');
  console.log('by condition:', JSON.stringify(byCondition));
  console.log('');
  console.log('next: read prompts.json, record into voice-recordings/audio/,');
  console.log('      then fill voice-recordings/transcripts.json and run');
  console.log('      pnpm voice:record-eval');
};

main();
