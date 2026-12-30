import type { VoiceEvalCase } from './scorer';

/**
 * The labelled eval set.
 *
 * IMPORTANT — read before trusting any number this produces:
 *
 * These cases were written by an engineer to cover the failure modes the PRD
 * cares about. They are NOT recordings of real users, and an accuracy score
 * against them is an upper bound, not a forecast. Clean text typed by someone
 * who already knows what the extractor should output is much easier than
 * Tamil code-switched speech over a scooter engine.
 *
 * Treat this as the harness working end to end. Then replace the utterances
 * with 100-200 real recordings from real people, keep the labels, and only
 * trust the number that comes back from those.
 *
 * Reference date for every case is 2026-12-30, a Wednesday. Relative dates are
 * resolved against it:
 *   today       -> 2026-12-30
 *   yesterday   -> 2026-12-29 (Tuesday)
 *
 * Categories are the seeded system set: Food, Groceries, Bills, Transport,
 * Baby, Shopping, Health, EMI, Others, Insurance, Medical, Travel, Salary,
 * Freelance, Business, Other.
 *
 * SCOPE, decided 2026-12-30 on the owner's instruction: Tamil and English only,
 * with Tanglish counted as in scope because that is how Tamil speakers actually
 * talk about money. The `hi-` and `te-` cases are kept, and kept passing, but
 * they are excluded from the headline by `scope.ts`. They cost nothing and they
 * protect the prompt for the day the scope widens; a number measured on a
 * language the owner cannot speak is not a number he can act on.
 */

const REF = '2026-12-30';

/** Shortcut for the boring fields, so each case shows only what it probes. */
const base = {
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

export const evalCases: VoiceEvalCase[] = [
  // ---------------------------------------------------------------- English
  {
    id: 'en-01',
    utterance: 'I bought groceries for 500 rupees.',
    referenceDate: REF,
    note: 'PRD example. Plain expense, no date spoken so today applies.',
    expected: {
      ...base,
      amount: 500,
      item: 'groceries',
      category: 'Groceries',
      original_transcript: 'I bought groceries for 500 rupees.',
      normalised_text: 'Bought groceries for ₹500',
    },
  },
  {
    id: 'en-02',
    utterance: 'I spent 200 rupees on petrol.',
    referenceDate: REF,
    note: 'PRD example.',
    expected: {
      ...base,
      amount: 200,
      item: 'petrol',
      category: 'Transport',
      original_transcript: 'I spent 200 rupees on petrol.',
      normalised_text: 'Spent ₹200 on petrol',
    },
  },
  {
    id: 'en-03',
    utterance: 'I received 50,000 rupees as salary.',
    referenceDate: REF,
    note: 'PRD example. Comma in the number.',
    expected: {
      ...base,
      type: 'income',
      amount: 50000,
      item: 'salary',
      category: 'Salary',
      original_transcript: 'I received 50,000 rupees as salary.',
      normalised_text: 'Received ₹50,000 as salary',
    },
  },
  {
    id: 'en-04',
    utterance: 'I paid 2,000 rupees for electricity.',
    referenceDate: REF,
    note: 'PRD example.',
    expected: {
      ...base,
      amount: 2000,
      item: 'electricity',
      category: 'Bills',
      original_transcript: 'I paid 2,000 rupees for electricity.',
      normalised_text: 'Paid ₹2,000 for electricity',
    },
  },
  {
    id: 'en-05',
    utterance: 'I spent 1,500 rupees on dinner yesterday.',
    referenceDate: REF,
    note: 'PRD example. Relative date must resolve to 2026-12-29.',
    expected: {
      ...base,
      amount: 1500,
      date: '2026-12-29',
      item: 'dinner',
      category: 'Food',
      original_transcript: 'I spent 1,500 rupees on dinner yesterday.',
      normalised_text: 'Spent ₹1,500 on dinner yesterday',
    },
  },
  {
    id: 'en-06',
    utterance: 'I paid five hundred rupees for the auto.',
    referenceDate: REF,
    note: 'Number word, not digits.',
    expected: {
      ...base,
      amount: 500,
      item: 'auto',
      category: 'Transport',
      original_transcript: 'I paid five hundred rupees for the auto.',
      normalised_text: 'Paid ₹500 for auto',
    },
  },
  {
    id: 'en-07',
    utterance: 'spent 450 at Saravana Stores for vegetables',
    referenceDate: REF,
    note: 'Merchant plus item in one clause.',
    expected: {
      ...base,
      amount: 450,
      merchant: 'Saravana Stores',
      item: 'vegetables',
      category: 'Groceries',
      original_transcript: 'spent 450 at Saravana Stores for vegetables',
      normalised_text: 'Spent ₹450 at Saravana Stores on vegetables',
    },
  },
  {
    id: 'en-08',
    utterance: 'paid 1200 via upi for the electricity bill',
    referenceDate: REF,
    note: 'Payment method must be captured, not dropped.',
    expected: {
      ...base,
      amount: 1200,
      item: 'electricity bill',
      payment_method: 'upi',
      category: 'Bills',
      original_transcript: 'paid 1200 via upi for the electricity bill',
      normalised_text: 'Paid ₹1,200 for electricity bill via UPI',
    },
  },
  {
    id: 'en-09',
    utterance: 'gave 50 rupees cash to the auto driver',
    referenceDate: REF,
    note: 'Cash stated as a noun.',
    expected: {
      ...base,
      amount: 50,
      payment_method: 'cash',
      item: 'auto fare',
      category: 'Transport',
      original_transcript: 'gave 50 rupees cash to the auto driver',
      normalised_text: 'Paid ₹50 cash to auto driver',
    },
  },
  {
    id: 'en-10',
    utterance: 'spent 250 on tea and snacks',
    referenceDate: REF,
    note: 'Two items, one amount. Must not split into two transactions.',
    expected: {
      ...base,
      amount: 250,
      item: 'tea and snacks',
      category: 'Food',
      original_transcript: 'spent 250 on tea and snacks',
      normalised_text: 'Spent ₹250 on tea and snacks',
    },
  },
  {
    id: 'en-11',
    utterance: 'spent 12000 for baby diapers',
    referenceDate: REF,
    note: 'Category depends on the item, not the verb.',
    expected: {
      ...base,
      amount: 12000,
      item: 'baby diapers',
      category: 'Baby',
      original_transcript: 'spent 12000 for baby diapers',
      normalised_text: 'Spent ₹12,000 on baby diapers',
    },
  },
  {
    id: 'en-12',
    utterance: '5k for flight tickets',
    referenceDate: REF,
    note: 'Shorthand "5k" means 5000.',
    expected: {
      ...base,
      amount: 5000,
      item: 'flight tickets',
      category: 'Travel',
      original_transcript: '5k for flight tickets',
      normalised_text: 'Spent ₹5,000 on flight tickets',
    },
  },
  {
    id: 'en-13',
    utterance: 'on the 25th I spent 800 on medicine',
    referenceDate: REF,
    note: 'Day-of-month only, in the current month.',
    expected: {
      ...base,
      amount: 800,
      date: '2026-12-25',
      item: 'medicine',
      category: 'Medical',
      original_transcript: 'on the 25th I spent 800 on medicine',
      normalised_text: 'Spent ₹800 on medicine on 25 Dec',
    },
  },
  {
    id: 'en-14',
    utterance: 'HDFC home loan EMI 22000 debited',
    referenceDate: REF,
    note: 'Bank-speak. EMI is the category and HDFC the payee.',
    expected: {
      ...base,
      amount: 22000,
      merchant: 'HDFC',
      item: 'home loan EMI',
      category: 'EMI',
      original_transcript: 'HDFC home loan EMI 22000 debited',
      normalised_text: 'Paid ₹22,000 HDFC home loan EMI',
    },
  },
  {
    id: 'en-15',
    utterance: 'I paid 20 dollars for coffee',
    referenceDate: REF,
    note: 'Non-INR currency must not be silently converted to rupees.',
    expected: {
      ...base,
      amount: 20,
      currency: 'USD',
      item: 'coffee',
      category: 'Food',
      original_transcript: 'I paid 20 dollars for coffee',
      normalised_text: 'Paid $20 for coffee',
    },
  },
  {
    id: 'en-16',
    utterance: 'got 5000 from Ramesh',
    referenceDate: REF,
    note: 'Income with a person as the source.',
    expected: {
      ...base,
      type: 'income',
      amount: 5000,
      merchant: 'Ramesh',
      original_transcript: 'got 5000 from Ramesh',
      normalised_text: 'Received ₹5,000 from Ramesh',
    },
  },

  // ------------------------------------------------------------------ Tamil
  {
    id: 'ta-01',
    utterance: 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்',
    referenceDate: REF,
    note: 'Tamil script, number word, yesterday. Language must be ta.',
    expected: {
      ...base,
      language: 'ta',
      amount: 500,
      date: '2026-12-29',
      item: 'groceries',
      category: 'Groceries',
      original_transcript: 'நேற்று மளிகை சாமான் வாங்கினேன் ஐந்நூறு ரூபாய்',
      normalised_text: 'Bought groceries for ₹500 yesterday',
    },
  },
  {
    id: 'ta-02',
    utterance: 'இருநூறு ரூபாய் பெட்ரோல் போட்டேன்',
    referenceDate: REF,
    note: 'Tamil script, number word, no date spoken.',
    expected: {
      ...base,
      language: 'ta',
      amount: 200,
      item: 'petrol',
      category: 'Transport',
      original_transcript: 'இருநூறு ரூபாய் பெட்ரோல் போட்டேன்',
      normalised_text: 'Spent ₹200 on petrol',
    },
  },
  {
    id: 'tan-01',
    utterance: 'naan innikku petrol poda 200 ruba kuduthen',
    referenceDate: REF,
    note: 'Tanglish. "innikku" is today; language is mixed, not ta.',
    expected: {
      ...base,
      language: 'mixed',
      amount: 200,
      item: 'petrol',
      category: 'Transport',
      original_transcript: 'naan innikku petrol poda 200 ruba kuduthen',
      normalised_text: 'Paid ₹200 for petrol today',
    },
  },
  {
    id: 'tan-02',
    utterance: 'yesterday dinner ku 1500 ruba spend pannen',
    referenceDate: REF,
    note: 'English word inside a Tamil sentence. Mixed, not en.',
    expected: {
      ...base,
      language: 'mixed',
      amount: 1500,
      date: '2026-12-29',
      item: 'dinner',
      category: 'Food',
      original_transcript: 'yesterday dinner ku 1500 ruba spend pannen',
      normalised_text: 'Spent ₹1,500 on dinner yesterday',
    },
  },
  {
    id: 'tan-03',
    utterance: 'amma ku 3000 ruba anuppunen',
    referenceDate: REF,
    note: 'Sent money to mother. No explicit date.',
    expected: {
      ...base,
      language: 'mixed',
      amount: 3000,
      merchant: 'Amma',
      category: 'Others',
      original_transcript: 'amma ku 3000 ruba anuppunen',
      normalised_text: 'Sent ₹3,000 to Amma',
    },
  },

  // ------------------------------------------------------------------ Hindi
  {
    id: 'hi-01',
    utterance: 'मैंने कल 300 रुपये में सब्ज़ी खरीदी',
    referenceDate: REF,
    note: 'Hindi, "कल" is yesterday.',
    expected: {
      ...base,
      language: 'hi',
      amount: 300,
      date: '2026-12-29',
      item: 'vegetables',
      category: 'Groceries',
      original_transcript: 'मैंने कल 300 रुपये में सब्ज़ी खरीदी',
      normalised_text: 'Bought vegetables for ₹300 yesterday',
    },
  },
  {
    id: 'hi-02',
    utterance: 'मुझे 1.5 लाख सैलरी मिली',
    referenceDate: REF,
    note: 'Lakh multiplier. No day spoken, so the date resolves to the reference date.',
    expected: {
      ...base,
      language: 'hi',
      type: 'income',
      amount: 150000,
      date: REF,
      item: 'salary',
      category: 'Salary',
      original_transcript: 'मुझे 1.5 लाख सैलरी मिली',
      normalised_text: 'Received ₹1,50,000 salary',
    },
  },

  // ----------------------------------------------------------------- Telugu
  {
    id: 'te-01',
    utterance: 'నిన్న పాలు కొన్నాను నూరు రూపాయలు',
    referenceDate: REF,
    note: 'Telugu, "నిన్న" is yesterday, number word.',
    expected: {
      ...base,
      language: 'te',
      amount: 100,
      date: '2026-12-29',
      item: 'milk',
      category: 'Groceries',
      original_transcript: 'నిన్న పాలు కొన్నాను నూరు రూపాయలు',
      normalised_text: 'Bought milk for ₹100 yesterday',
    },
  },

  // -------------------------------------------------- Must not invent values
  {
    id: 'gap-01',
    utterance: 'I bought groceries at Reliance',
    referenceDate: REF,
    note: 'No amount spoken. Must ask, never assume.',
    expected: {
      ...base,
      amount: null,
      currency: null,
      needs_clarification: true,
      clarification_question: 'How much did you spend at Reliance?',
      merchant: 'Reliance',
      item: 'groceries',
      category: 'Groceries',
      original_transcript: 'I bought groceries at Reliance',
      normalised_text: 'Bought groceries at Reliance',
    },
  },
  {
    id: 'gap-02',
    utterance: 'Amazon 1500',
    referenceDate: REF,
    note: 'Amount but no direction. Could be a purchase or a refund, so the type must be asked for.',
    expected: {
      ...base,
      type: null,
      amount: 1500,
      needs_clarification: true,
      clarification_question: 'Was this ₹1,500 you spent or received?',
      merchant: 'Amazon',
      original_transcript: 'Amazon 1500',
      normalised_text: '₹1,500 Amazon',
    },
  },
  {
    id: 'gap-03',
    utterance: 'I paid 300 for lunch last Tuesday',
    referenceDate: REF,
    note: 'A weekday name resolves to the most recent past occurrence. Reference date is Wednesday 30 Dec, so "last Tuesday" is 29 Dec.',
    expected: {
      ...base,
      amount: 300,
      date: '2026-12-29',
      item: 'lunch',
      category: 'Food',
      original_transcript: 'I paid 300 for lunch last Tuesday',
      normalised_text: 'Paid ₹300 for lunch last Tuesday',
    },
  },
  {
    id: 'gap-04',
    utterance: 'two thousand five hundred rupees for rent',
    referenceDate: REF,
    note: 'No Rent label is seeded, so the honest answer is the catch-all Others rather than a wrong label or a null.',
    expected: {
      ...base,
      amount: 2500,
      item: 'rent',
      category: 'Others',
      original_transcript: 'two thousand five hundred rupees for rent',
      normalised_text: 'Paid ₹2,500 for rent',
    },
  },

  // ------------------------------------------------------- Not transactions
  {
    id: 'q-01',
    utterance: 'How much did I spend this month?',
    referenceDate: REF,
    note: 'A question. Nothing may be written.',
    expected: {
      ...base,
      is_transaction: false,
      type: null,
      amount: null,
      currency: null,
      date: null,
      original_transcript: 'How much did I spend this month?',
      normalised_text: 'Asked about spending this month',
    },
  },
  {
    id: 'q-02',
    utterance: "what's my balance",
    referenceDate: REF,
    note: 'A question, terse.',
    expected: {
      ...base,
      is_transaction: false,
      type: null,
      amount: null,
      currency: null,
      date: null,
      original_transcript: "what's my balance",
      normalised_text: 'Asked for account balance',
    },
  },
  {
    id: 'q-03',
    utterance: 'hello',
    referenceDate: REF,
    note: 'Small talk. Must not create a transaction.',
    expected: {
      ...base,
      is_transaction: false,
      type: null,
      amount: null,
      currency: null,
      date: null,
      original_transcript: 'hello',
      normalised_text: 'Greeting',
    },
  },
];
