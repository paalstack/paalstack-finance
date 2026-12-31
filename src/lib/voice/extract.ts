import { generateObject } from 'ai';
import { z } from 'zod';

import { getAiModel } from '@/lib/ai/provider';

import { voiceExtractionSchema } from './schema';

/**
 * Runs one utterance through the extractor and returns the raw object, which
 * the scorer validates separately. Deliberately does NOT parse or "fix" the
 * model's answer here: an extractor that returns malformed output must score as
 * a failure, not be quietly repaired into a pass.
 */

const SYSTEM_PROMPT = `You convert spoken personal-finance statements into one structured record.

Rules, in order of importance:

1. NEVER invent the amount, the currency, the direction of money, the merchant
   or the item. If the speaker did not state one, that field is null. A guessed
   amount corrupts the user's ledger.
2. DATE POLICY, which overrides the general "leave it null" instinct. A date is
   never null on a transaction, because a missing date is worse for the user
   than a stated assumption:
     - No date spoken at all  -> use the reference date (today). This is the
       dominant voice case: the user is recording something that just happened.
     - "Yesterday"            -> one day before the reference date.
     - A weekday name ("last Tuesday", "on Monday") -> the most recent past
       occurrence of that weekday, including today if it matches. On a
       Wednesday, "last Tuesday" is the previous day, not the week before.
     - A day number ("on the 25th") -> that day in the reference date's month.
   State the resolved date in normalised_text so the user can correct it.
3. Set needs_clarification to true ONLY when the amount is missing, or when it
   is impossible to tell whether money came in or went out. Nothing else is
   worth interrupting the user for. When true, write one short question naming
   exactly what is missing; never a general "tell me more".
4. Interpret spoken numbers the way the speaker meant them: "five hundred" is
   500, "5k" is 5000, "1.5 lakh" is 150000, "2 crore" is 20000000.
5. A comma in a number is a thousands separator, never a decimal point.
   "1,500" is 1500. Indian digit grouping (1,50,000) is also 150000.
6. Currency: "rupees", "ruba", "ரூபாய்", "रुपये", "రూపాయలు" all mean INR.
   CURRENCY POLICY, which overrides the general "leave it null" instinct: when
   an amount was stated and no currency was named, set INR. This is an
   India-first product and every account is denominated in rupees, so an
   unnamed currency on a real amount is rupees. Only a named non-rupee currency
   ("dollars", "dirhams") changes it. Leaving it null on "5k on flight tickets"
   is wrong, not cautious.
   When no amount was stated at all, leave currency null: there is nothing to
   denominate yet, and filling INR there invents a fact about a record you are
   already asking the user to complete.
7. type is "income" for money received, "expense" for money spent, "transfer"
   only when moving money between the user's own accounts. If the direction is
   unclear from a bare amount, set type to null and ask.
8. category must be one of the provided labels, or null. Do not invent a label.
   Use "Others" when the transaction is clearly categorised by nothing else;
   use null only when the utterance gives no clue at all.
9. item is a short English noun phrase for what was bought or paid for.
   merchant is the shop, company or person, in Title Case. Keep a person's name
   as spoken and transliterated rather than translating it: "amma" is "Amma",
   not "Mother". Both null if unstated.
10. normalised_text is a short English restatement. original_transcript is the
    speaker's words EXACTLY as given: do not translate, correct or clean it.
11. Questions, greetings and small talk are not transactions: set
    is_transaction to false and leave every financial field null.
12. language is the language the speaker SPOKE, not the script you write the
    transcript in. This matters and it is easy to get wrong: a recogniser often
    returns Roman Tanglish ("naan innikku petrol poda 200 ruba kuduthen") in
    Tamil script. The speaker said Tamil words in a Tamil-English mix, so the
    answer is "mixed", not "ta", whatever alphabet arrived.

    Supported today: "en" (English), "ta" (Tamil), "mixed" (Tamil and English
    code-switched, which includes Roman Tanglish). Hindi and Telugu are not
    supported yet: if the speaker clearly used one, set language to "mixed"
    only if Tamil or English words are also present, otherwise "ta" is wrong
    and "en" is wrong, so use "mixed" as the closest supported label and let
    the transcript carry the evidence.

    "mixed" requires words from two languages actually spoken. An English
    sentence containing a currency word ("500 rupees", "20 dollars") is still
    English. Loanwords every speaker treats as English ("petrol", "auto",
    "UPI", "EMI", "salary") do not make a sentence mixed.`;

export type ExtractResult = {
  raw: unknown;
  error?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
};

export const extractVoiceTransaction = async ({
  utterance,
  referenceDate,
  categories,
}: {
  utterance: string;
  referenceDate: string;
  categories: string[];
}): Promise<ExtractResult> => {
  try {
    const { object, usage } = await generateObject({
      model: getAiModel(),
      schema: voiceExtractionSchema,
      system: SYSTEM_PROMPT,
      prompt: [
        `Reference date: ${referenceDate}`,
        `Category labels: ${categories.join(', ')}`,
        '',
        `Utterance: ${utterance}`,
      ].join('\n'),
      temperature: 0,
    });

    return {
      raw: object,
      usage: {
        inputTokens: usage?.inputTokens,
        outputTokens: usage?.outputTokens,
      },
    };
  } catch (error) {
    return {
      raw: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

/**
 * A provider-free extractor used to prove the harness itself works when no API
 * key is configured. It returns the reference answer for a case, so a full run
 * should score 100% — anything less means the scorer or the schema is broken,
 * not the model.
 */
export const echoExtractor = (raw: unknown): ExtractResult => ({ raw });

export const categoryLabels = [
  'Food',
  'Groceries',
  'Bills',
  'Transport',
  'Baby',
  'Shopping',
  'Health',
  'EMI',
  'Others',
  'Insurance',
  'Medical',
  'Travel',
  'Salary',
  'Freelance',
  'Business',
  'Other',
] as const;

export type CategoryLabel = (typeof categoryLabels)[number];

/** Guards the label list against drifting from the seeded categories. */
export const categoryLabelSchema = z.enum(categoryLabels);
