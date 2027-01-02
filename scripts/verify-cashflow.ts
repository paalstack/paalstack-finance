/**
 * Prints the cash-flow forecast for one real user, from the real database.
 *
 * The unit tests prove the arithmetic against fixtures. This proves the wiring: that
 * the rows the app actually stores turn into obligations, credits and a forecast, and
 * that the numbers that come out are the ones a person would read on the home screen.
 *
 * Usage:
 *   pnpm verify:cashflow <user-id-or-email>
 *
 * Exits 1 when the user has no accounts, because a forecast about nothing is not a
 * result and reporting it as success would be a lie.
 */
import { eq } from 'drizzle-orm';

import { detectBounceRisk, fundingNeeded } from '@/lib/cashflow/bounce-risk';
import { buildForecast, dailySpendAllowance, daysBetween } from '@/lib/cashflow/forecast';
import { loadCashflowInputs } from '@/lib/cashflow/inputs';
import { loadLeakAudit } from '@/lib/cashflow/leak-query';
import { formatMinor } from '@/lib/cashflow/money';
import { chooseNextAction, describeSafeToSpend } from '@/lib/cashflow/next-action';
import { db } from '@/lib/db';
import { profiles } from '@/lib/db/schema';

const argument = process.argv[2];

if (!argument) {
  console.error('Usage: pnpm verify:cashflow <user-id-or-email>');
  process.exit(2);
}

const isEmail = argument.includes('@');

const [profile] = await db
  .select({ id: profiles.id, email: profiles.email, currency: profiles.currency })
  .from(profiles)
  .where(isEmail ? eq(profiles.email, argument) : eq(profiles.id, argument))
  .limit(1);

if (!profile) {
  console.error(`No profile matches ${argument}`);
  process.exit(2);
}

const inputs = await loadCashflowInputs(profile.id);
const money = (value: number) => formatMinor(value, { currency: inputs.currency });

console.log(`\nUser        ${profile.email ?? profile.id}`);
console.log(`Today       ${inputs.today} (Asia/Kolkata)`);
console.log(`Accounts    ${inputs.hasAccounts ? 'yes' : 'none'}`);
console.log(`Balance     ${money(inputs.startingBalance)}`);

if (!inputs.hasAccounts) {
  console.error('\nNo accounts, so there is nothing to forecast. Add one and re-run.');
  process.exit(1);
}

console.log(`Buffer      ${money(inputs.settings.safetyBuffer)}`);
console.log(`Warning at  T-${inputs.settings.bounceWarningDays}`);

console.log(`\nObligations (${inputs.obligations.length})`);
for (const o of inputs.obligations.sort((a, b) => a.dueDate.localeCompare(b.dueDate))) {
  console.log(`  ${o.dueDate}  ${o.kind.padEnd(11)} ${money(o.amount).padStart(12)}  ${o.name}`);
}

console.log(`\nCredits (${inputs.credits.length})`);
for (const c of inputs.credits.sort((a, b) => a.date.localeCompare(b.date))) {
  console.log(`  ${c.date}  ${money(c.amount).padStart(12)}  ${c.name}`);
}

const dailySpend = dailySpendAllowance({ today: inputs.today, spendByDay: inputs.spendByDay });

const forecast = buildForecast({
  today: inputs.today,
  startingBalance: inputs.startingBalance,
  currency: inputs.currency,
  obligations: inputs.obligations,
  credits: inputs.credits,
  dailySpend,
  safetyBuffer: inputs.settings.safetyBuffer,
  salaryDay: inputs.settings.salaryDay,
  horizonDays: inputs.settings.forecastHorizonDays,
});

const risks = detectBounceRisk({
  forecast,
  today: inputs.today,
  warningDays: inputs.settings.bounceWarningDays,
});

const leak = await loadLeakAudit(profile.id, inputs.today);

const action = chooseNextAction({
  currency: inputs.currency,
  forecast,
  risks,
  safeToSpend: forecast.safeToSpend,
  spentToday: inputs.spentToday,
  leak: leak.biggest ? { name: leak.biggest.name, amount: leak.biggest.monthlyEquivalent } : null,
});

const salaryIn = forecast.nextSalaryDate
  ? daysBetween(inputs.today, forecast.nextSalaryDate)
  : null;

console.log('\nForecast');
console.log(`  Window        ${forecast.from} to ${forecast.to} (${forecast.points.length} days)`);
console.log(`  Usual day     ${money(dailySpend)} (median of the last 90 days)`);
console.log(`  Safe to spend ${money(forecast.safeToSpend)}`);
console.log(
  `  Sentence      ${describeSafeToSpend({
    amount: forecast.safeToSpend,
    currency: inputs.currency,
    daysUntilSalary: salaryIn,
    hasSalaryDate: forecast.nextSalaryDate !== null,
  })}`
);
console.log(
  `  Next salary   ${forecast.nextSalaryDate ?? 'unknown'}${salaryIn === null ? '' : ` (${salaryIn} days)`}`
);
console.log(`  Committed     ${money(forecast.committedUntilSalary)}`);
console.log(
  `  Projected low ${money(forecast.low.balance)} on ${forecast.low.date} (${forecast.low.confidence})`
);
console.log(`  Shortfall     ${forecast.shortfallDate ?? 'none'}`);

console.log(`\nBounce risk (T-${inputs.settings.bounceWarningDays})`);
if (risks.risks.length === 0) {
  console.log('  none');
} else {
  for (const risk of risks.risks) {
    console.log(
      `  ${risk.dueDate}  ${risk.name}: ${money(risk.amount)}, short ${money(risk.shortfall)} (${risk.certainty})`
    );
  }
  console.log(`  To move: ${money(fundingNeeded(risks.risks))}`);
}

console.log('\nSubscription audit');
console.log(`  History       ${leak.insufficientHistory ? 'not enough' : 'ok'}`);
console.log(`  Flagged       ${leak.candidates.length}`);
for (const c of leak.candidates.slice(0, 5)) {
  console.log(
    `  ${c.name}: ${money(c.monthlyEquivalent)}/month, ${c.occurrences} charges, confidence ${c.confidence}`
  );
}

console.log('\nNext action');
console.log(`  [${action.urgency}] ${action.title}`);
console.log(`  ${action.detail}`);

/** The pool keeps node alive, so the script ends itself once the output is written. */
process.exit(0);
