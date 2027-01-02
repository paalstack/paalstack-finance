import { type Metadata } from 'next';

import { DebtView } from '@/features/debt/debt-view';

export const metadata: Metadata = { title: 'Debt plan' };

const DebtPage = () => <DebtView />;

export default DebtPage;
