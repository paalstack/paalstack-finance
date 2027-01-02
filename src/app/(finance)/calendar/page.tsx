import { type Metadata } from 'next';

import { CalendarView } from '@/features/calendar/calendar-view';

export const metadata: Metadata = { title: 'Calendar' };

const CalendarPage = () => <CalendarView />;

export default CalendarPage;
