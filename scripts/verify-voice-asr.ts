/**
 * Runs every committed recording through the real transcription path and reports
 * what actually came back.
 *
 *     pnpm voice:verify-asr
 *
 * Two numbers, and they answer different questions:
 *
 *   usable        the text arrived in a script this product serves
 *   amount intact the number the speaker said is in the transcript
 *
 * The second is the one that decides whether voice is shippable. A transcript in
 * the right script with the wrong amount passes the first and fails the user.
 *
 * This exercises `transcribeAudio` including its retry ladder, so it counts
 * provider calls: Groq's free tier allows 100 `whisper-large-v3` requests per
 * day, and 30 files with retries can approach that. Run it when the answer
 * matters, not on a schedule.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';

import { classifyTranscript, transcribeAudio } from '@/lib/voice/transcribe';

type PromptRow = {
  id: string;
  language?: string;
  expected?: { amount?: number };
};

/** `prompts.json` has been written in two shapes, so both are accepted. */
const loadPrompts = (): PromptRow[] => {
  const raw: unknown = JSON.parse(readFileSync('voice-recordings/prompts.json', 'utf8'));

  if (Array.isArray(raw)) return raw as PromptRow[];

  if (raw && typeof raw === 'object') {
    const container = raw as { prompts?: unknown };
    if (Array.isArray(container.prompts)) return container.prompts as PromptRow[];

    return Object.entries(raw as Record<string, unknown>).map(([id, value]) => ({
      id,
      ...(value && typeof value === 'object' ? (value as Omit<PromptRow, 'id'>) : {}),
    }));
  }

  return [];
};

type Result = {
  id: string;
  expected: string | undefined;
  want: number | null;
  amountOk: boolean;
  usable: boolean;
  attempts: number;
  degraded: boolean;
  transcript: string;
  error?: string;
};

const rows = loadPrompts();
const meta = new Map(rows.map((r) => [r.id, r]));

/**
 * `--filter=<substring>` and `--limit=<n>` exist because a full pass is slow.
 *
 * Large-v3 on CPU takes roughly 36 seconds per file here, so all 30 recordings
 * is 18 minutes: fine as a nightly check, useless for iterating on one failure.
 * The filter is a plain substring match on the prompt id.
 */
const arg = (name: string): string | null => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

const filter = arg('filter');
const limit = arg('limit') ? Number(arg('limit')) : null;

const files = readdirSync('voice-recordings/audio')
  .filter((f) => /\.(wav|m4a|webm|mp3|ogg|opus)$/i.test(f))
  .filter((f) => (filter ? f.includes(filter) : true))
  .sort()
  .slice(0, limit ?? undefined)
  .map((f) => `voice-recordings/audio/${f}`);

const results: Result[] = [];

for (const file of files) {
  const id = basename(file).replace(/\.\w+$/, '');
  const row = meta.get(id);
  const want = row?.expected?.amount ?? null;
  const audio = new Uint8Array(readFileSync(file));

  try {
    const out = await transcribeAudio({ audio });
    const verdict = classifyTranscript(out.transcript);
    const usable = verdict === 'usable';

    const digits = out.transcript.replace(/,/g, '');
    const numbers = [...digits.matchAll(/\d+(?:\.\d+)?/g)].map((m) => Number(m[0]));
    const amountOk = want !== null && numbers.some((n) => Math.abs(n - want) < 0.01);

    results.push({
      id,
      expected: row?.language,
      want,
      amountOk,
      usable,
      attempts: out.attempts,
      degraded: out.degraded,
      transcript: out.transcript,
    });

    console.log(
      `${id.padEnd(10)} exp=${String(row?.language).padEnd(6)} ` +
        `lang=${String(out.language).padEnd(5)} att=${out.attempts} ` +
        `${usable ? 'OK ' : 'BAD'} amt=${amountOk ? 'ok' : `WANT ${String(want)}`} ${out.transcript.slice(
          0,
          50
        )}`
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    results.push({
      id,
      expected: row?.language,
      want,
      amountOk: false,
      usable: false,
      attempts: 0,
      degraded: true,
      transcript: '',
      error: message,
    });
    console.log(`${id.padEnd(10)} ERROR ${message.slice(0, 80)}`);
  }

  await new Promise((resolve) => setTimeout(resolve, 800));
}

const errored = results.filter((r) => r.error);
const usable = results.filter((r) => r.usable).length;
const amounts = results.filter((r) => r.amountOk).length;
const retried = results.filter((r) => r.attempts > 1).length;

console.log(`\nusable ${usable}/${results.length}`);
console.log(`amount intact ${amounts}/${results.length}`);
console.log(`needed a retry: ${retried}`);
console.log(
  `still degraded: ${
    results
      .filter((r) => r.degraded)
      .map((r) => r.id)
      .join(', ') || 'none'
  }`
);
if (errored.length > 0) {
  console.log(`errored: ${errored.map((r) => r.id).join(', ')}`);
}

writeFileSync('/tmp/voice-asr-results.json', JSON.stringify(results, null, 2));

process.exitCode = errored.length > 0 ? 1 : 0;
