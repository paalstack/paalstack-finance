import { type Metadata } from 'next';

import { VoiceView } from '@/features/voice';
import { isTranscriptionEnabled } from '@/lib/voice/transcribe';

export const metadata: Metadata = { title: 'Voice' };

/**
 * Resolved on the server, the same way `AssistantPage` resolves `aiEnabled`.
 *
 * The recorder used to be offered unconditionally. Production has no
 * `TRANSCRIBE_API_KEY`, so `/voice` rendered a working microphone button whose
 * every recording came back 503 "Voice capture is not configured" - a feature
 * that looked shipped and was not. That is the same defect the billing screen had
 * on 2027-01-02, and the same fix: tell the customer before they speak, not after.
 *
 * Read here rather than fetched from an endpoint because the answer is a property
 * of the deployment, not of the user. There is nothing to poll and nothing that
 * changes while the page is open.
 *
 * This page is dynamic as a result. It was static before, which was the bug in a
 * different shape: a static render bakes in whatever the build machine's
 * environment said, so a page built before the keys were set would have kept
 * claiming voice was unavailable afterwards.
 */
const VoicePage = () => <VoiceView transcriptionEnabled={isTranscriptionEnabled()} />;

export default VoicePage;
