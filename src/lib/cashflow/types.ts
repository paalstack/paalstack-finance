import { type Minor } from './money';

/**
 * What kind of commitment a debit is.
 *
 * The set is chosen for what the calendar groups by and what the copy can say,
 * not for accounting taxonomy. `emi` and `credit_card` are separate because they
 * fail differently: a missed EMI damages a credit score for years, a missed card
 * payment costs interest from day one. `sip` is separate from `bill` because it is
 * an investment outflow the user chose, and telling somebody their SIP might
 * bounce is a different sentence from telling them their electricity bill might.
 */
export type ObligationKind =
  'emi' | 'credit_card' | 'rent' | 'bill' | 'sip' | 'insurance' | 'other';

/** Where the row came from, so the UI can link back to the thing that owns it. */
export type ObligationSource = 'recurring' | 'loan' | 'import';

export type Obligation = {
  /** Stable within one forecast: `<source>:<sourceId>:<dueDate>`. */
  id: string;
  kind: ObligationKind;
  name: string;
  amount: Minor;
  currency: string;
  /** `YYYY-MM-DD`, the day the money leaves. */
  dueDate: string;
  accountId: string | null;
  source: ObligationSource;
  sourceId: string;
  /** False for a remind-only schedule: it is expected, not guaranteed. */
  autoPost: boolean;
};

/** A credit the forecast can rely on: salary, a rent received, an interest payout. */
export type ExpectedCredit = {
  id: string;
  name: string;
  amount: Minor;
  currency: string;
  date: string;
  source: ObligationSource;
  sourceId: string;
};

/**
 * How sure the forecast is about a date.
 *
 * `certain` is a scheduled row the user entered. `estimated` is a projection:
 * an average daily spend, or a loan EMI whose date was derived because the loan
 * row does not store one. The distinction is the difference between "your rent
 * bounces" and "you are probably short", and the UI must not present the second
 * as the first.
 */
export type Confidence = 'certain' | 'estimated';

export type { Minor };
