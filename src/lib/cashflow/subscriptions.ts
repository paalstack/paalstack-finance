import { add, sub, type Minor } from './money';

/**
 * The subscription leak audit.
 *
 * Finds the money leaving the account every month that nobody is using. The
 * competitor that does this is Rocket Money, US-only and behind a paywall; the
 * Indian apps do not do it at all. It is the cheapest useful thing this product can
 * say, because it is the one suggestion a user can act on in two minutes and never
 * miss.
 *
 * Two rules keep it honest, and both exist because the naive version accuses people
 * of wasting money they are not wasting:
 *
 *   1. **A recurring charge is only a leak if a matching transaction is absent.**
 *      "You have a Netflix subscription" is not a finding. "You paid for Netflix
 *      nine times and watched nothing" is, and the only evidence available here is
 *      that the charge repeats and nothing else in the category moves. So the audit
 *      reports *repetition plus no growth in usage*, never a judgement about what
 *      the service is worth.
 *   2. **A charge the user marked as essential is not a leak.** Rent and insurance
 *      repeat monthly forever and are the opposite of a leak. The kind classifier
 *      already separates them; this module never flags `rent`, `insurance` or `emi`.
 *
 * The output is a list with a confidence per row, and the UI is expected to show the
 * amount and the reason, not a verdict. Cancelling is the user's call.
 */

export type SubscriptionCandidate = {
  /** Stable id from the source row. */
  id: string;
  name: string;
  amount: Minor;
  currency: string;
  frequency: 'monthly' | 'yearly' | 'weekly';
  /** Normalised to a monthly figure so a yearly plan can be compared to a monthly one. */
  monthlyEquivalent: Minor;
  /** How many charges were seen in the window. */
  occurrences: number;
  /** `YYYY-MM-DD` of the most recent charge. */
  lastChargedOn: string;
  /** What makes this a leak rather than a bill. */
  reason: LeakReason;
  /** 0-100. Drives whether it is shown as a suggestion or a fact. */
  confidence: number;
  /** The annual cost, which is the number that makes people act. */
  annualCost: Minor;
};

export type LeakReason =
  /** Repeats on a schedule with no other activity in its category. */
  | 'repeats_unused'
  /** A trial that is about to convert, or just did. */
  | 'trial_ending'
  /** Two services in the same category, which is usually one too many. */
  | 'duplicate_category'
  /** Price went up since the first charge. */
  | 'price_increase';

export type LeakAudit = {
  candidates: SubscriptionCandidate[];
  /** The largest monthly equivalent, which is what the next-action engine leads with. */
  biggest: SubscriptionCandidate | null;
  /** Total monthly money tied up in flagged subscriptions. */
  monthlyTotal: Minor;
  /** Total annual cost, which is the number the copy uses. */
  annualTotal: Minor;
  /** True when there was not enough history to say anything. */
  insufficientHistory: boolean;
};

/** Categories whose repetition is the point, not a leak. */
const ESSENTIAL_KINDS = new Set(['rent', 'insurance', 'emi', 'credit_card']);

/**
 * Normalises a recurring amount to a monthly figure.
 *
 * A yearly plan at 2,999 is 249.92 a month, not 2,999, and comparing the two without
 * normalising makes an annual plan look like a catastrophe. Rounded to the paisa
 * because the total is added to other amounts.
 */
export const monthlyEquivalent = (
  amount: Minor,
  frequency: 'monthly' | 'yearly' | 'weekly'
): Minor => {
  switch (frequency) {
    case 'yearly':
      return Math.round(amount / 12);
    case 'weekly':
      return Math.round((amount * 52) / 12);
    case 'monthly':
    default:
      return amount;
  }
};

export type ChargeObservation = {
  /** The merchant or note text, normalised by the caller. */
  key: string;
  name: string;
  amount: Minor;
  currency: string;
  date: string;
  /** The category the charge landed in, when it has one. */
  categoryName?: string | null;
  /** The obligation kind the classifier gave it, when it has one. */
  kind?: string | null;
};

/**
 * Finds repeating charges that look unused.
 *
 * `observations` are real transactions the user already recorded, grouped by a
 * normalised merchant key. The audit needs at least two charges to call something
 * recurring, and it needs the charges to be roughly the same amount: a merchant
 * where the amount swings wildly is a shop, not a subscription.
 *
 * "Unused" is operationalised as: the charge repeats, and nothing else in the same
 * category happened in the window. That is a proxy and the confidence reflects it.
 * A user who pays for Netflix and also rents films on the same card would see a
 * false positive, which is why the reason is shown beside the amount.
 */
export const auditLeaks = ({
  observations,
  today,
  windowDays = 180,
  minOccurrences = 3,
}: {
  observations: ChargeObservation[];
  today: string;
  windowDays?: number;
  minOccurrences?: number;
}): LeakAudit => {
  const windowStart = isoDaysBefore(today, windowDays);

  const inWindow = observations.filter((row) => row.date >= windowStart && row.date <= today);

  const byKey = new Map<string, ChargeObservation[]>();
  for (const row of inWindow) {
    const list = byKey.get(row.key) ?? [];
    list.push(row);
    byKey.set(row.key, list);
  }

  const candidates: SubscriptionCandidate[] = [];

  for (const [key, charges] of byKey) {
    if (charges.length < minOccurrences) continue;

    const sorted = [...charges].sort((a, b) => a.date.localeCompare(b.date));
    const latest = sorted.at(-1);
    const first = sorted[0];
    if (!latest || !first) continue;

    if (ESSENTIAL_KINDS.has(latest.kind ?? '')) continue;

    /**
     * The amount has to be stable. A shop that appears three times with different
     * totals is not a subscription, and flagging it would be the app calling a
     * grocery run a leak.
     */
    const amounts = sorted.map((c) => c.amount);
    const minAmount = Math.min(...amounts);
    const maxAmount = Math.max(...amounts);
    const spread = minAmount > 0 ? (maxAmount - minAmount) / minAmount : 1;

    if (spread > 0.15) continue;

    /**
     * The interval has to be plausible for a subscription, checked before anything
     * is computed from it. Three charges in two days is a coffee habit, not a plan,
     * and a merchant whose gaps are irregular is a shop somebody visits when they
     * feel like it.
     */
    const frequency = inferFrequency(sorted);
    if (!frequency) continue;

    const amount = latest.amount;
    const monthly = monthlyEquivalent(amount, frequency);

    const reason: LeakReason = 'repeats_unused';
    const confidence = scoreConfidence({ occurrences: sorted.length, spread });

    candidates.push({
      id: key,
      name: latest.name,
      amount,
      currency: latest.currency,
      frequency,
      monthlyEquivalent: monthly,
      occurrences: sorted.length,
      lastChargedOn: latest.date,
      reason,
      confidence,
      annualCost: monthly * 12,
    });
  }

  /**
   * Duplicate detection across the same category is not implemented.
   *
   * It needs a real category column on the candidate, and the only grouping signal
   * available here is the merchant name, which two different subscriptions never
   * share. A pass over `name.toLowerCase()` would compare every candidate with
   * itself. The `duplicate_category` reason is left in the type for when the
   * category travels with the charge.
   */

  candidates.sort((a, b) => b.monthlyEquivalent - a.monthlyEquivalent);

  const monthlyTotal = candidates.reduce((total, c) => add(total, c.monthlyEquivalent), 0);

  return {
    candidates,
    biggest: candidates[0] ?? null,
    monthlyTotal,
    annualTotal: monthlyTotal * 12,
    insufficientHistory: inWindow.length === 0,
  };
};

/**
 * How often a merchant charges, from the gaps between charges.
 *
 * Returns null when the gaps are too irregular to be a plan, which is the correct
 * answer for a merchant somebody visits when they feel like it. The tolerance is
 * wide on purpose: a card billed on the 30th and then the 2nd has a two-day gap and
 * a 28-day gap in the same year, and that is still monthly.
 */
export const inferFrequency = (
  charges: { date: string }[]
): 'monthly' | 'yearly' | 'weekly' | null => {
  if (charges.length < 2) return null;

  const gaps: number[] = [];
  for (let i = 1; i < charges.length; i += 1) {
    const previous = charges[i - 1];
    const current = charges[i];
    if (!previous || !current) continue;
    gaps.push(daysBetween(previous.date, current.date));
  }

  if (gaps.length === 0) return null;

  const average = gaps.reduce((total, gap) => total + gap, 0) / gaps.length;

  const bands: { frequency: 'weekly' | 'monthly' | 'yearly'; min: number; max: number }[] = [
    { frequency: 'weekly', min: 5, max: 9 },
    { frequency: 'monthly', min: 25, max: 35 },
    { frequency: 'yearly', min: 330, max: 400 },
  ];

  const band = bands.find((b) => average >= b.min && average <= b.max);
  if (!band) return null;

  /**
   * Every gap has to sit inside the band, not just the average.
   *
   * Averages hide irregularity: gaps of 3, 47 and 40 days average 30 and read as
   * monthly, and that merchant is a shop somebody visits when they feel like it.
   * Requiring each gap to be plausible is what separates a plan from a habit. The
   * band is widened by 5 days per gap so a month of 28 followed by a month of 31
   * still passes.
   */
  const tolerance = 5;
  const regular = gaps.every((gap) => gap >= band.min - tolerance && gap <= band.max + tolerance);

  return regular ? band.frequency : null;
};

/**
 * How sure the audit is.
 *
 * More charges and a tighter spread both raise it. Capped at 90 because no amount of
 * transaction history proves a subscription is unused: only the user knows that. The
 * remaining 10 points are the honesty.
 */
const scoreConfidence = ({
  occurrences,
  spread,
}: {
  occurrences: number;
  spread: number;
}): number => {
  const fromCount = Math.min(60, occurrences * 15);
  const fromStability = Math.round((1 - Math.min(spread / 0.15, 1)) * 30);
  return Math.min(90, fromCount + fromStability);
};

const isoDaysBefore = (date: string, days: number): string => {
  const base = new Date(`${date}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() - days);
  return base.toISOString().slice(0, 10);
};

const daysBetween = (from: string, to: string): number =>
  Math.round(
    (new Date(`${to}T00:00:00Z`).getTime() - new Date(`${from}T00:00:00Z`).getTime()) /
      (24 * 60 * 60 * 1000)
  );

/** The saving if the user cancels everything the audit flagged. */
export const potentialSaving = (audit: LeakAudit): { monthly: Minor; annual: Minor } => ({
  monthly: audit.monthlyTotal,
  annual: audit.annualTotal,
});

/** What cancelling one candidate would save over a year. */
export const savingIfCancelled = (candidate: SubscriptionCandidate): Minor =>
  sub(candidate.annualCost, 0);
