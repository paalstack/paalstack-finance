'use client';

import { TypographyP } from '@paalstack/react-ui';
import { useRouter } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';

import { createBrowserSupabaseClient } from '@/lib/supabase';

/**
 * Client-side half of the auth callback.
 *
 * Supabase's implicit flow returns `#access_token=...&refresh_token=...`, and
 * a URL fragment is never sent to the server. This page reads it, hands the
 * tokens to the browser client so the session lands in cookies, then forwards
 * the user on. Without it, every implicit-flow link looked expired.
 */
const SessionBridge = () => {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const run = async () => {
      const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
      const accessToken = params.get('access_token');
      const refreshToken = params.get('refresh_token');
      const next = new URLSearchParams(window.location.search).get('next') ?? '/dashboard';

      const hashError = params.get('error_description') ?? params.get('error');
      if (hashError) {
        setError(hashError.replace(/\+/g, ' '));
        return;
      }

      if (!accessToken || !refreshToken) {
        setError('That link is missing its sign-in token. Request a new one.');
        return;
      }

      const supabase = createBrowserSupabaseClient();
      const { error: sessionError } = await supabase.auth.setSession({
        access_token: accessToken,
        refresh_token: refreshToken,
      });

      if (sessionError) {
        setError(sessionError.message);
        return;
      }

      const destination = next.startsWith('/') ? next : '/dashboard';
      router.replace(destination);
      router.refresh();
    };

    void run();
  }, [router]);

  return (
    <div className="flex min-h-screen items-center justify-center p-6">
      <TypographyP className="text-center text-sm">{error ?? 'Finishing sign-in...'}</TypographyP>
    </div>
  );
};

const SessionPage = () => (
  <Suspense
    fallback={
      <div className="flex min-h-screen items-center justify-center p-6">
        <TypographyP className="text-center text-sm">Finishing sign-in...</TypographyP>
      </div>
    }
  >
    <SessionBridge />
  </Suspense>
);

export default SessionPage;
