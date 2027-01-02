/**
 * Asks Razorpay what each configured plan id actually is.
 *
 * Run this after setting or changing `RAZORPAY_PLAN_*`, and before going live:
 *
 *     pnpm billing:check-plans
 *
 * It exists because of a specific afternoon. Two live plans were created as
 * `yearly x 12` - Razorpay reads that as once every twelve years, not once a
 * year, and renders it "Once in 12 Years" in the dashboard. Nothing in the code
 * would ever have noticed: the plan id resolves, checkout succeeds, the webhook
 * upserts, the row looks right. The only symptom is that the customer is billed
 * ₹2,999 once and then not again for a decade.
 *
 * Plans are immutable and cannot be deleted, so a wrong one is permanent. Catching
 * it here costs one API call; catching it after a customer's first charge costs a
 * support conversation and a manual credit.
 *
 * Exits 0 when every configured plan matches its cycle, 1 when one does not, and
 * 2 when the check could not run at all (billing unconfigured, or Razorpay
 * unreachable). The distinction matters in CI: 2 means "could not check", which
 * is not the same as "the plans are wrong".
 */
import { isBillingEnabled } from '@/lib/billing/client';
import { verifyConfiguredPlans } from '@/lib/billing/plans';

const main = async () => {
  if (!isBillingEnabled()) {
    console.error('Billing is not configured: set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET first.');
    process.exit(2);
  }

  const mismatches = await verifyConfiguredPlans();

  if (mismatches === null) {
    console.error('No RAZORPAY_PLAN_* variables are set, so there is nothing to check.');
    process.exit(2);
  }

  if (mismatches.length === 0) {
    console.log('OK: every configured plan matches its billing cycle.');
    process.exit(0);
  }

  console.error(`FAILED: ${mismatches.length} configured plan(s) do not match their cycle.\n`);
  for (const m of mismatches) {
    console.error(`  ${m.planId}  configured as ${m.configuredAs}`);
    console.error(`    Razorpay says ${m.actual}, expected ${m.expected}`);
  }
  console.error(
    '\nA plan cannot be edited or deleted. Create a new one with the right interval and point the env var at it.'
  );
  process.exit(1);
};

void main();
