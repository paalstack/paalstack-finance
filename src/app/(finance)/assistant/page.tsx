import { type Metadata } from 'next';
import { redirect } from 'next/navigation';

import { AssistantView } from '@/features/ai';
import { isAiEnabled, listConversations } from '@/lib/ai';
import { getCurrentUser } from '@/lib/auth';

export const metadata: Metadata = { title: 'Assistant' };

const AssistantPage = async () => {
  const user = await getCurrentUser();
  if (!user) redirect('/login');

  const conversations = await listConversations(user.id);

  // Resolved on the server: the chat route is the only thing that needs the
  // provider, but the UI should say the assistant is off *before* the user
  // types a message and waits for a 502.
  return <AssistantView conversations={conversations} aiEnabled={isAiEnabled()} />;
};

export default AssistantPage;
