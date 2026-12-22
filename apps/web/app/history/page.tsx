import type { Metadata } from 'next';
import { Nav } from '../nav';
import { HistoryTable } from './history-table';

export const metadata: Metadata = { title: 'Publish history · Social Media Studio' };

export default function HistoryPage() {
  return (
    <main className="mx-auto flex max-w-6xl flex-col gap-8 px-6 py-12">
      <Nav />
      <header>
        <h1 className="text-3xl font-semibold text-white">Publish history</h1>
        <p className="mt-2 text-slate-400">
          Every publish attempt and its result. One slot has at most one success.
        </p>
      </header>
      <HistoryTable />
    </main>
  );
}
