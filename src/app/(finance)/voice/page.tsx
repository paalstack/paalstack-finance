import { type Metadata } from 'next';

import { VoiceView } from '@/features/voice';

export const metadata: Metadata = { title: 'Voice' };

const VoicePage = () => <VoiceView />;

export default VoicePage;
