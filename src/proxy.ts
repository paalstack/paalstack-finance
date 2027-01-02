import { type NextRequest, NextResponse } from 'next/server';

import { createMiddlewareClient } from '@/lib/supabase/middleware';

const AUTH_ROUTES = ['/login', '/signup', '/forgot-password'];
const PROTECTED_PREFIXES = [
  '/dashboard',
  '/assistant',
  '/accounts',
  '/transactions',
  '/categories',
  '/budgets',
  '/loans',
  '/reports',
  '/settings',
  '/invite',
  /**
   * `/voice` was missing here, and the gap was invisible from the code.
   *
   * The page renders `VoiceView`, which needs a session for `/api/voice/*`, so an
   * unauthenticated visitor reached a recording screen whose every request would
   * 401. Nothing errored at the route level — the proxy simply did not list the
   * path — and the only way it surfaced was an e2e assertion that every protected
   * prefix redirects with its `next` param. Found by running that suite, which had
   * never been executed because the Playwright config did not exist.
   */
  '/voice',
];

export const proxy = async (request: NextRequest) => {
  const { supabase, supabaseResponse } = createMiddlewareClient(request);

  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname } = request.nextUrl;

  const isAuthRoute = AUTH_ROUTES.some((r) => pathname.startsWith(r));
  const isProtected = PROTECTED_PREFIXES.some((p) => pathname.startsWith(p));

  if (!user && isProtected) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.searchParams.set('next', pathname);
    return NextResponse.redirect(url);
  }

  if (user && isAuthRoute) {
    const next = request.nextUrl.searchParams.get('next') ?? '/dashboard';
    const url = request.nextUrl.clone();
    url.pathname = next;
    url.search = '';
    return NextResponse.redirect(url);
  }

  return supabaseResponse;
};

/**
 * `/api` is excluded deliberately.
 *
 * Those routes authenticate themselves, and they accept a bearer token as well
 * as a cookie. Running the middleware first would do a Supabase auth round trip
 * that the route then repeats, and it would write session cookies onto a
 * response meant for a mobile client that has no cookie jar. The middleware's
 * job is redirecting browsers to /login; an API answers with 401 and says why.
 */
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|api/.*|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)',
  ],
};
