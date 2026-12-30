import { useMutation } from '@tanstack/react-query';

import { signUpAction, type SignupActionResult } from '@/lib/actions/auth-actions';
import { type SignupInput } from '@/lib/validations/auth';

/** The success half of the action's result — the hook throws on the error half. */
export type SignupSuccess = Exclude<SignupActionResult, { error: string }>;

/**
 * Returns the action's outcome rather than swallowing it. Callers need to know
 * whether a session exists: with email confirmation on, a successful signup
 * creates the account but no session, and pretending otherwise is what made a
 * fresh signup fail later at login with "Email not confirmed".
 */
export const useSignup = () =>
  useMutation<SignupSuccess, Error, SignupInput>({
    mutationFn: async (input: SignupInput) => {
      const result = await signUpAction(input);
      if ('error' in result) throw new Error(result.error);
      return result;
    },
  });
