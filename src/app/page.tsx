import { redirect } from 'next/navigation';

/**
 * The root goes to the guardian, not the dashboard.
 *
 * The product's promise is on the home screen: what is safe to spend, what is next,
 * and what to do. Sending a signed-in user to the historical dashboard first makes
 * them read a month of the past before they learn anything about today, which is the
 * habit this app exists to break.
 */
const RootPage = () => {
  redirect('/home');
};

export default RootPage;
