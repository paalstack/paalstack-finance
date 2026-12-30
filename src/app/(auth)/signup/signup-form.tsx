'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Form, toast, TypographyP } from '@paalstack/react-ui';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';

import { useSignup } from '@/features/auth';
import { signupSchema, type SignupInput } from '@/lib/validations/auth';

type Outcome = { kind: 'pending' | 'exists'; email: string };

export const SignupForm = () => {
  const router = useRouter();
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const { mutateAsync } = useSignup();

  const form = useForm<SignupInput>({
    resolver: zodResolver(signupSchema),
  });

  const handleSubmit = async (data: SignupInput) => {
    try {
      const result = await mutateAsync(data);

      // A session means email confirmation is off and the account is already
      // usable, so send them straight in. Otherwise be explicit that the
      // account is not usable until the emailed link is opened — this is the
      // step that used to fail silently.
      if (result.status === 'signed_in') {
        router.push('/dashboard');
        router.refresh();
        return;
      }

      setOutcome({
        kind: result.status === 'account_exists' ? 'exists' : 'pending',
        email: result.email,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to create account');
    }
  };

  if (outcome?.kind === 'exists') {
    return (
      <div className="space-y-3">
        <TypographyP className="text-center text-sm font-medium">
          An account already exists for this email.
        </TypographyP>
        <TypographyP className="text-muted-foreground text-center text-sm">
          We did not send another confirmation email, because {outcome.email} is already registered.
          Sign in instead, or reset the password if you have forgotten it.
        </TypographyP>
        <div className="flex justify-center gap-4 text-sm">
          <Link className="underline" href="/login">
            Sign in
          </Link>
          <Link className="underline" href="/forgot-password">
            Reset password
          </Link>
        </div>
      </div>
    );
  }

  if (outcome) {
    return (
      <div className="space-y-3">
        <TypographyP className="text-center text-sm font-medium">
          Check your email to confirm your account.
        </TypographyP>
        <TypographyP className="text-muted-foreground text-center text-sm">
          We sent a confirmation link to {outcome.email}. Open it, then sign in. Nothing arrives
          within a few minutes? Check the spam folder, then try again.
        </TypographyP>
      </div>
    );
  }

  return (
    <Form
      form={form}
      onSubmit={handleSubmit}
      fields={[
        {
          type: 'input',
          name: 'full_name',
          label: 'Full name',
          required: true,
          inputProps: { autoComplete: 'name' },
        },
        {
          type: 'input',
          name: 'email',
          label: 'Email',
          inputType: 'email',
          required: true,
          placeholder: 'you@example.com',
          inputProps: { autoComplete: 'email' },
        },
        {
          type: 'input',
          name: 'password',
          label: 'Password',
          inputType: 'password',
          required: true,
          inputProps: { autoComplete: 'new-password' },
        },
        {
          type: 'input',
          name: 'confirm_password',
          label: 'Confirm password',
          inputType: 'password',
          required: true,
          inputProps: { autoComplete: 'new-password' },
        },
      ]}
      submitText="Create account"
      hideResetButton
    />
  );
};
