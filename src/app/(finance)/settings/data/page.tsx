import { type Metadata } from 'next';
import { redirect } from 'next/navigation';

import { AccountDataView } from '@/features/settings/account-data-view';
import { requireAuth } from '@/lib/auth';

export const metadata: Metadata = { title: 'Your data' };

/**
 * The page resolves the session itself so the view can receive the email as a prop.
 *
 * The layout above already redirects an unauthenticated visitor, so this is defence in
 * depth rather than the primary guard: a page that renders a delete button needs to know
 * which account it is deleting, and it must not render at all if it cannot find out.
 */
const AccountDataPage = async () => {
  const { user, error } = await requireAuth();

  if (error || !user?.email) {
    return redirect('/login');
  }

  return <AccountDataView email={user.email} />;
};

export default AccountDataPage;
