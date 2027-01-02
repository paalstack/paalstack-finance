import { type Metadata } from 'next';

import { HomeView } from '@/features/home/home-view';

export const metadata: Metadata = { title: 'Home' };

const HomePage = () => <HomeView />;

export default HomePage;
