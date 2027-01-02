import { type Metadata } from 'next';

import { McpAuditView } from '@/features/settings';

export const metadata: Metadata = { title: 'Assistant activity' };

const AssistantActivityPage = () => <McpAuditView />;

export default AssistantActivityPage;
