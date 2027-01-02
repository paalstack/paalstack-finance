import { z } from 'zod';

import { authenticateRequest } from '@/lib/api/auth';
import { readJsonBody } from '@/lib/api/body';
import { enforceRateLimit } from '@/lib/api/rate-limit';
import { failure, handleRouteError, ok } from '@/lib/api/respond';
import { simulatePrepayment } from '@/lib/cashflow/debt';
import { loadLoanForSimulation } from '@/lib/cashflow/debt-query';
import { formatMinor } from '@/lib/cashflow/money';
import { ERROR_CODES } from '@/lib/utils/error';

/**
 * POST /api/cashflow/debt/prepay
 *
 * What an extra payment now would save.
 *
 * The arithmetic is `simulatePrepayment`, which is tested to the paisa, so this route
 * is only validation and one read. That separation is the reason the simulator can be
 * trusted: nothing here computes.
 *
 * `amount` is in major units because it comes from a form where the user typed
 * "50000". It is converted to paise once, here, at the boundary. Sending paise from a
 * client that already had a number would be a second conversion that eventually gets
 * forgotten.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const bodySchema = z.object({
  loanId: z.string().uuid('Invalid loan'),
  amount: z.coerce
    .number()
    .positive('The prepayment must be more than zero')
    .max(100_000_000, 'That amount is larger than this app supports')
    .multipleOf(0.01, 'Max 2 decimal places'),
});

export const POST = async (request: Request) => {
  const { auth, response } = await authenticateRequest(request);
  if (!auth) return response;

  const limited = await enforceRateLimit(auth.user.id, 'write');
  if (limited) return limited;

  const read = await readJsonBody(request);
  if (!read.ok) return read.response;

  const parsed = bodySchema.safeParse(read.body);
  if (!parsed.success) {
    return failure(
      422,
      ERROR_CODES.VALIDATION_ERROR,
      parsed.error.issues[0]?.message ?? 'Invalid input'
    );
  }

  try {
    const loan = await loadLoanForSimulation(auth.user.id, parsed.data.loanId);

    if (!loan) {
      return failure(404, ERROR_CODES.NOT_FOUND, 'Loan not found');
    }

    const result = simulatePrepayment({
      loan,
      prepayment: Math.round(parsed.data.amount * 100),
    });

    return ok({
      loanId: result.loanId,
      loanName: loan.name,
      prepayment: result.prepayment,
      prepaymentDisplay: formatMinor(result.prepayment, { currency: loan.currency }),
      monthsSaved: result.monthsSaved,
      interestSaved: result.interestSaved,
      interestSavedDisplay: formatMinor(result.interestSaved, { currency: loan.currency }),
      baselineInterest: result.baselineInterest,
      baselineInterestDisplay: formatMinor(result.baselineInterest, { currency: loan.currency }),
      baselineMonths: result.baselineMonths,
      newInterest: result.newInterest,
      newInterestDisplay: formatMinor(result.newInterest, { currency: loan.currency }),
      newMonths: result.newMonths,
      closesLoan: result.closesLoan,
      /**
       * The comparison, not advice. Prepaying a 14% loan is equivalent to a
       * guaranteed 14% return, and the app states that arithmetic and stops. It never
       * names an alternative and never says which to choose, which is the line between
       * explaining a number and giving investment advice.
       */
      breakEvenAnnualReturnPercent: result.breakEvenAnnualReturnPercent,
    });
  } catch (error) {
    return handleRouteError(error);
  }
};
