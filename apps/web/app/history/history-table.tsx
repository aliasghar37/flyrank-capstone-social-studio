'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, formatTime, statusClass } from '../../lib/api';

interface Attempt {
  id: string;
  slotId: string;
  platform: string;
  attemptNo: number;
  adapterKey: string;
  status: string;
  slotStatus: string;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  externalUrl: string | null;
  workerId: string;
  startedAt: string;
}

const FILTERS = ['', 'succeeded', 'failed_retryable', 'failed_permanent', 'uncertain'];

export function HistoryTable() {
  const [attempts, setAttempts] = useState<Attempt[]>([]);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const query = status ? `?status=${status}&limit=200` : '?limit=200';
      setAttempts((await api<{ attempts: Attempt[] }>(`/api/history${query}`)).attempts);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [status]);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  return (
    <section className="flex flex-col gap-4">
      <div className="flex items-center gap-3 text-sm">
        <label className="text-slate-400" htmlFor="status">
          Status
        </label>
        <select
          id="status"
          className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {FILTERS.map((f) => (
            <option key={f} value={f}>
              {f || 'all'}
            </option>
          ))}
        </select>
        <span className="text-slate-500">Refreshes every 5 s</span>
      </div>

      {error && <p className="text-rose-300">{error}</p>}

      <div className="overflow-x-auto rounded-xl border border-slate-800">
        <table className="w-full text-left text-sm">
          <thead className="bg-slate-900 text-slate-400">
            <tr>
              <th className="px-3 py-2">Started</th>
              <th className="px-3 py-2">Platform</th>
              <th className="px-3 py-2">Adapter</th>
              <th className="px-3 py-2">#</th>
              <th className="px-3 py-2">Attempt</th>
              <th className="px-3 py-2">Slot</th>
              <th className="px-3 py-2">Error</th>
              <th className="px-3 py-2">Post</th>
            </tr>
          </thead>
          <tbody>
            {attempts.map((a) => (
              <tr key={a.id} className="border-t border-slate-800 align-top">
                <td className="whitespace-nowrap px-3 py-2 text-slate-300">
                  {formatTime(a.startedAt)}
                </td>
                <td className="px-3 py-2 capitalize">{a.platform}</td>
                <td className="px-3 py-2 font-mono text-xs">{a.adapterKey}</td>
                <td className="px-3 py-2">{a.attemptNo}</td>
                <td className="px-3 py-2">
                  <span className={statusClass(a.status)}>{a.status}</span>
                </td>
                <td className="px-3 py-2">
                  <span className={statusClass(a.slotStatus)}>{a.slotStatus}</span>
                </td>
                <td className="max-w-xs px-3 py-2 text-xs text-slate-400">
                  {a.errorCode && <span className="font-mono">{a.errorCode}</span>}
                  {a.httpStatus && <span> ({a.httpStatus})</span>}
                  {a.errorMessage && <p className="mt-1 break-words">{a.errorMessage}</p>}
                </td>
                <td className="px-3 py-2">
                  {a.externalUrl ? (
                    <a
                      className="text-sky-300 underline-offset-2 hover:underline"
                      href={a.externalUrl}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {a.adapterKey.startsWith('mock_') ? 'Preview' : 'Live message'}
                    </a>
                  ) : (
                    <span className="text-slate-600">—</span>
                  )}
                </td>
              </tr>
            ))}
            {attempts.length === 0 && (
              <tr>
                <td className="px-3 py-6 text-center text-slate-500" colSpan={8}>
                  No publish attempts yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
