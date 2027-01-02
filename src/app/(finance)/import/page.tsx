import { type Metadata } from 'next';

import { ImportView } from '@/features/import/import-view';

export const metadata: Metadata = { title: 'Import statement' };

const ImportPage = () => <ImportView />;

export default ImportPage;
