import { type Metadata } from 'next';

import { CashflowSettingsView } from '@/features/settings/cashflow-settings-view';

export const metadata: Metadata = { title: 'Guardian settings' };

const CashflowSettingsPage = () => <CashflowSettingsView />;

export default CashflowSettingsPage;
