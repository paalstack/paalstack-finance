'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { Form, toast } from '@paalstack/react-ui';
import { useRouter, useSearchParams } from 'next/navigation';
import { useEffect, useRef } from 'react';
import { useForm } from 'react-hook-form';

import { useLogin } from '@/features/auth';
import { loginSchema, type LoginInput } from '@/lib/validations/auth';

export const LoginForm = () => {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { mutateAsync } = useLogin();
  const shownError = useRef(false);

  const form = useForm<LoginInput>({
    resolver: zodResolver(loginSchema),
  });

  // The auth callback and the proxy redirect land here with a reason in the
  // query string. Surfacing it beats a blank login page after a failed
  // confirmation link.
  useEffect(() => {
    const error = searchParams.get('error');
    if (error && !shownError.current) {
      shownError.current = true;
      toast.error(error);
    }
  }, [searchParams]);

  const handleSubmit = async (data: LoginInput) => {
    try {
      await mutateAsync(data);
      const next = searchParams.get('next');
      router.push(next?.startsWith('/') ? next : '/dashboard');
      router.refresh();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Failed to sign in');
    }
  };

  return (
    <Form
      form={form}
      onSubmit={handleSubmit}
      fields={[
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
          inputProps: { autoComplete: 'current-password' },
        },
      ]}
      submitText="Sign in"
      hideResetButton
    />
  );
};
