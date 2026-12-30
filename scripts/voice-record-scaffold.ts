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
  language: 'ta' | 'en' | 'hi' | 'te' | 'mixed';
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
 * 48 prompts: 12 per language family, spread across four noise conditions.
 *
 * Conditions matter more than they look. A model that scores 98% on quiet
 * speech and 78% on a moving scooter is a 78% product, because people record
 * expenses while walking to the car.
 */
const prompts: Prompt[] = [
  // ---------------------------------------------------------------- English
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
    condition: 'street',
    say: 'I paid 1,200 rupees for the electricity bill.',
    expected: { ...base, amount: 1200, item: 'electricity bill', category: 'Bills' },
  },
  {
    id: 'r-en-04',
    language: 'en',
    condition: 'street',
    say: 'I spent 250 rupees on tea and snacks.',
    expected: { ...base, amount: 250, item: 'tea and snacks', category: 'Food' },
  },
  {
    id: 'r-en-05',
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
    id: 'r-en-06',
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
    id: 'r-en-07',
    language: 'en',
    condition: 'indoor-tv',
    say: 'I received 50,000 rupees as salary.',
    expected: { ...base, type: 'income', amount: 50000, item: 'salary', category: 'Salary' },
  },
  {
    id: 'r-en-08',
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
    id: 'r-en-09',
    language: 'en',
    condition: 'quiet',
    say: 'Spent 5k on flight tickets.',
    expected: { ...base, amount: 5000, item: 'flight tickets', category: 'Travel' },
  },
  {
    id: 'r-en-10',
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
    id: 'r-en-11',
    language: 'en',
    condition: 'vehicle',
    say: 'I paid 20 dollars for coffee.',
    expected: { ...base, amount: 20, currency: 'USD', item: 'coffee', category: 'Food' },
  },
  {
    id: 'r-en-12',
    language: 'en',
    condition: 'indoor-tv',
    say: 'Spent 12,000 rupees on baby diapers.',
    expected: { ...base, amount: 12000, item: 'baby diapers', category: 'Baby' },
  },

  // ------------------------------------------------------------------ Tamil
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
    condition: 'street',
    say: 'ஆயிரத்து ஐந்நூறு ரூபாய் மளிகைக்கு செலவு',
    expected: { ...base, language: 'ta', amount: 1500, item: 'groceries', category: 'Groceries' },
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
    condition: 'vehicle',
    say: 'நூறு ரூபாய் பால் வாங்கினேன்',
    expected: { ...base, language: 'ta', amount: 100, item: 'milk', category: 'Groceries' },
  },
  {
    id: 'r-ta-06',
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
    id: 'r-ta-07',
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
    id: 'r-ta-08',
    language: 'ta',
    condition: 'indoor-tv',
    say: 'ஆயிரம் ரூபாய் மருந்து வாங்கினேன்',
    expected: { ...base, language: 'ta', amount: 1000, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-ta-09',
    language: 'ta',
    condition: 'quiet',
    say: 'இருபத்தைந்தாயிரம் ரூபாய் குழந்தை பிறந்த செலவு',
    expected: { ...base, language: 'ta', amount: 25000, item: 'baby expenses', category: 'Baby' },
  },
  {
    id: 'r-ta-10',
    language: 'ta',
    condition: 'street',
    say: 'எண்ணூறு ரூபாய் மின்சார பில் கட்டினேன்',
    expected: { ...base, language: 'ta', amount: 800, item: 'electricity bill', category: 'Bills' },
  },
  {
    id: 'r-ta-11',
    language: 'ta',
    condition: 'vehicle',
    say: 'ஆயிரத்து இருநூறு ரூபாய் பஸ் டிக்கெட்',
    expected: { ...base, language: 'ta', amount: 1200, item: 'bus ticket', category: 'Travel' },
  },
  {
    id: 'r-ta-12',
    language: 'ta',
    condition: 'indoor-tv',
    say: 'அம்மாவுக்கு மூவாயிரம் ரூபாய் அனுப்பினேன்',
    expected: { ...base, language: 'ta', amount: 3000, merchant: 'Amma', category: 'Others' },
  },

  // --------------------------------------------------------------- Tanglish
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
    id: 'r-tan-03',
    language: 'mixed',
    condition: 'street',
    say: 'Groceries ku 800 ruba selavu aachu',
    expected: { ...base, language: 'mixed', amount: 800, item: 'groceries', category: 'Groceries' },
  },
  {
    id: 'r-tan-04',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Auto ku 60 ruba kuduthen',
    expected: { ...base, language: 'mixed', amount: 60, item: 'auto fare', category: 'Transport' },
  },
  {
    id: 'r-tan-05',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Amma ku 3000 ruba anuppunen',
    expected: { ...base, language: 'mixed', amount: 3000, merchant: 'Amma', category: 'Others' },
  },
  {
    id: 'r-tan-06',
    language: 'mixed',
    condition: 'indoor-tv',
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
  {
    id: 'r-tan-07',
    language: 'mixed',
    condition: 'indoor-tv',
    say: 'Electricity bill ku 1100 ruba pay pannen',
    expected: {
      ...base,
      language: 'mixed',
      amount: 1100,
      item: 'electricity bill',
      category: 'Bills',
    },
  },
  {
    id: 'r-tan-08',
    language: 'mixed',
    condition: 'quiet',
    say: 'Medicine ku 350 ruba spent pannen',
    expected: { ...base, language: 'mixed', amount: 350, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-tan-09',
    language: 'mixed',
    condition: 'street',
    say: 'Diapers ku 900 ruba selavu',
    expected: { ...base, language: 'mixed', amount: 900, item: 'diapers', category: 'Baby' },
  },
  {
    id: 'r-tan-10',
    language: 'mixed',
    condition: 'vehicle',
    say: 'Petrol 250 ruba poten',
    expected: { ...base, language: 'mixed', amount: 250, item: 'petrol', category: 'Transport' },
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
    condition: 'quiet',
    say: 'Lunch ku 180 ruba',
    expected: { ...base, language: 'mixed', amount: 180, item: 'lunch', category: 'Food' },
  },

  // ----------------------------------------------------------------- Hindi
  {
    id: 'r-hi-01',
    language: 'hi',
    condition: 'quiet',
    say: 'मैंने कल 300 रुपये में सब्ज़ी खरीदी',
    expected: {
      ...base,
      language: 'hi',
      amount: 300,
      date: '2026-12-29',
      item: 'vegetables',
      category: 'Groceries',
    },
  },
  {
    id: 'r-hi-02',
    language: 'hi',
    condition: 'street',
    say: 'पेट्रोल के लिए दो सौ रुपये दिए',
    expected: { ...base, language: 'hi', amount: 200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-hi-03',
    language: 'hi',
    condition: 'street',
    say: 'बिजली का बिल एक हज़ार दो सौ रुपये',
    expected: {
      ...base,
      language: 'hi',
      amount: 1200,
      item: 'electricity bill',
      category: 'Bills',
    },
  },
  {
    id: 'r-hi-04',
    language: 'hi',
    condition: 'vehicle',
    say: 'ऑटो को पचास रुपये दिए',
    expected: { ...base, language: 'hi', amount: 50, item: 'auto fare', category: 'Transport' },
  },
  {
    id: 'r-hi-05',
    language: 'hi',
    condition: 'vehicle',
    say: 'दूध के लिए साठ रुपये',
    expected: { ...base, language: 'hi', amount: 60, item: 'milk', category: 'Groceries' },
  },
  {
    id: 'r-hi-06',
    language: 'hi',
    condition: 'indoor-tv',
    say: 'मुझे पचास हज़ार रुपये सैलरी मिली',
    expected: {
      ...base,
      language: 'hi',
      type: 'income',
      amount: 50000,
      item: 'salary',
      category: 'Salary',
    },
  },
  {
    id: 'r-hi-07',
    language: 'hi',
    condition: 'indoor-tv',
    say: 'दवा के लिए आठ सौ रुपये खर्च हुए',
    expected: { ...base, language: 'hi', amount: 800, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-hi-08',
    language: 'hi',
    condition: 'quiet',
    say: 'डेढ़ हज़ार रुपये का डिनर',
    expected: { ...base, language: 'hi', amount: 1500, item: 'dinner', category: 'Food' },
  },
  {
    id: 'r-hi-09',
    language: 'hi',
    condition: 'street',
    say: 'बच्चे के डायपर पाँच सौ रुपये',
    expected: { ...base, language: 'hi', amount: 500, item: 'diapers', category: 'Baby' },
  },
  {
    id: 'r-hi-10',
    language: 'hi',
    condition: 'vehicle',
    say: 'किराए के लिए दस हज़ार रुपये दिए',
    expected: { ...base, language: 'hi', amount: 10000, item: 'rent', category: 'Others' },
  },
  {
    id: 'r-hi-11',
    language: 'hi',
    condition: 'indoor-tv',
    say: 'मम्मी को तीन हज़ार रुपये भेजे',
    expected: { ...base, language: 'hi', amount: 3000, merchant: 'Mummy', category: 'Others' },
  },
  {
    id: 'r-hi-12',
    language: 'hi',
    condition: 'quiet',
    say: 'एक लाख पचास हज़ार रुपये की सैलरी',
    expected: {
      ...base,
      language: 'hi',
      type: 'income',
      amount: 150000,
      item: 'salary',
      category: 'Salary',
    },
  },

  // ---------------------------------------------------------------- Telugu
  {
    id: 'r-te-01',
    language: 'te',
    condition: 'quiet',
    say: 'నిన్న పాలు కొన్నాను నూరు రూపాయలు',
    expected: {
      ...base,
      language: 'te',
      amount: 100,
      date: '2026-12-29',
      item: 'milk',
      category: 'Groceries',
    },
  },
  {
    id: 'r-te-02',
    language: 'te',
    condition: 'street',
    say: 'పెట్రోల్ కి రెండు వందల రూపాయలు ఇచ్చాను',
    expected: { ...base, language: 'te', amount: 200, item: 'petrol', category: 'Transport' },
  },
  {
    id: 'r-te-03',
    language: 'te',
    condition: 'street',
    say: 'కూరగాయలు ఐదు వందల రూపాయలు',
    expected: { ...base, language: 'te', amount: 500, item: 'vegetables', category: 'Groceries' },
  },
  {
    id: 'r-te-04',
    language: 'te',
    condition: 'vehicle',
    say: 'ఆటో కి యాభై రూపాయలు చెల్లించాను',
    expected: { ...base, language: 'te', amount: 50, item: 'auto fare', category: 'Transport' },
  },
  {
    id: 'r-te-05',
    language: 'te',
    condition: 'vehicle',
    say: 'కరెంట్ బిల్లు వెయ్యి రెండు వందల రూపాయలు',
    expected: {
      ...base,
      language: 'te',
      amount: 1200,
      item: 'electricity bill',
      category: 'Bills',
    },
  },
  {
    id: 'r-te-06',
    language: 'te',
    condition: 'indoor-tv',
    say: 'నాకు యాభై వేల రూపాయల జీతం వచ్చింది',
    expected: {
      ...base,
      language: 'te',
      type: 'income',
      amount: 50000,
      item: 'salary',
      category: 'Salary',
    },
  },
  {
    id: 'r-te-07',
    language: 'te',
    condition: 'indoor-tv',
    say: 'మందులకు ఎనిమిది వందల రూపాయలు',
    expected: { ...base, language: 'te', amount: 800, item: 'medicine', category: 'Medical' },
  },
  {
    id: 'r-te-08',
    language: 'te',
    condition: 'quiet',
    say: 'భోజనానికి వెయ్యి ఐదు వందల రూపాయలు',
    expected: { ...base, language: 'te', amount: 1500, item: 'dinner', category: 'Food' },
  },
  {
    id: 'r-te-09',
    language: 'te',
    condition: 'street',
    say: 'పిల్లల డైపర్లకు తొమ్మిది వందల రూపాయలు',
    expected: { ...base, language: 'te', amount: 900, item: 'diapers', category: 'Baby' },
  },
  {
    id: 'r-te-10',
    language: 'te',
    condition: 'vehicle',
    say: 'అద్దెకు పది వేల రూపాయలు ఇచ్చాను',
    expected: { ...base, language: 'te', amount: 10000, item: 'rent', category: 'Others' },
  },
  {
    id: 'r-te-11',
    language: 'te',
    condition: 'indoor-tv',
    say: 'అమ్మకు మూడు వేల రూపాయలు పంపాను',
    expected: { ...base, language: 'te', amount: 3000, merchant: 'Amma', category: 'Others' },
  },
  {
    id: 'r-te-12',
    language: 'te',
    condition: 'quiet',
    say: 'జీతం లక్షన్నర రూపాయలు',
    expected: {
      ...base,
      language: 'te',
      type: 'income',
      amount: 150000,
      item: 'salary',
      category: 'Salary',
    },
  },
];

const buildReadme = (count: number): string => `# Voice recording pack

${count} lines, spread across five language families and four noise conditions.
Read them out loud, one file per line, and the accuracy number stops being a
guess.

## Why the lines are pre-written

Hand-labelling this many recordings is a day of work and it is where these
exercises usually die. Here the prompt *is* the label: because you read a known
line, the correct extraction is already known. Your only job is confirming what
the recogniser heard.

## Record

1. Read \`prompts.json\`. Each entry has \`say\` — the exact line — and
   \`condition\` — where to be when you say it.
2. Record one file per prompt into \`audio/\`, named \`<id>.wav\` or \`<id>.m4a\`.
   \`r-ta-03.wav\`, not \`recording 3.wav\`.
3. Phone voice memo is fine. Don't clean it up, don't re-record a stumble —
   stumbles are the point.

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

- **extraction accuracy** — the model given the correct transcript. This is
  what you can measure today.
- **ASR accuracy** — whether the speech was heard correctly at all. Needs a
  speech-to-text provider wired in, which is not built yet.

Do not merge them. A single "voice accuracy" figure tells you nothing about
whether to fix the recogniser or the extractor.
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
