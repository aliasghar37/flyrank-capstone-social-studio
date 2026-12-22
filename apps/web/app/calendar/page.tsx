import type { Metadata } from 'next';
import { Nav } from '../nav';
import { CalendarView } from './calendar-view';

export const metadata: Metadata = { title: 'Calendar · Social Media Studio' };

export default function CalendarPage() {
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-8 px-6 py-12">
      <Nav />
      <header>
        <h1 className="text-3xl font-semibold text-white">Calendar</h1>
        <p className="mt-2 text-slate-400">
          Scheduled slots by day. Cancel a slot before it publishes, or settle an uncertain one
          after checking the platform.
        </p>
      </header>
      <CalendarView />
    </main>
  );
}
