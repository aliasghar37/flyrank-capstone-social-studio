'use client';

import { useCallback, useEffect, useState } from 'react';
import { api, statusClass } from '../../lib/api';

interface Slot {
  id: string;
  platform: string;
  adapterKey: string;
  scheduledAt: string;
  status: string;
  attemptCount: number;
  externalUrl: string | null;
  lastError: string | null;
  postTitle: string | null;
}

function dayKey(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, {
    weekday: 'long',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  });
}

export function CalendarView() {
  const [slots, setSlots] = useState<Slot[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const from = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const query = `?from=${encodeURIComponent(from)}&limit=500`;
      setSlots((await api<{ slots: Slot[] }>(`/api/slots${query}`)).slots);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, [load]);

  async function act(id: string, path: string, init: RequestInit) {
    setBusy(id);
    try {
      await api(path, init);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  const days = new Map<string, Slot[]>();
  for (const slot of slots) {
    const key = dayKey(slot.scheduledAt);
    days.set(key, [...(days.get(key) ?? []), slot]);
  }

  return (
    <section className="flex flex-col gap-6">
      {error && <p className="text-rose-300">{error}</p>}
      {slots.length === 0 && (
        <p className="text-slate-500">Nothing scheduled in the last week or ahead.</p>
      )}

      {[...days].map(([day, daySlots]) => (
        <div key={day} className="flex flex-col gap-2">
          <h2 className="text-sm font-medium uppercase tracking-widest text-slate-500">{day}</h2>
          {daySlots.map((slot) => (
            <article
              key={slot.id}
              className="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/40 px-4 py-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="flex flex-col gap-1">
                <div className="flex items-center gap-3">
                  <span className="font-mono text-sm text-slate-300">
                    {new Date(slot.scheduledAt).toLocaleTimeString()}
                  </span>
                  <span className={statusClass(slot.status)}>{slot.status}</span>
                  <span className="text-sm capitalize text-slate-300">{slot.platform}</span>
                  <span className="font-mono text-xs text-slate-500">{slot.adapterKey}</span>
                </div>
                <p className="text-sm text-slate-400">{slot.postTitle}</p>
                {slot.lastError && <p className="text-xs text-amber-300">{slot.lastError}</p>}
                {slot.status === 'retry_wait' && (
                  <p className="text-xs text-slate-500">Attempts so far: {slot.attemptCount}</p>
                )}
              </div>

              <div className="flex shrink-0 gap-2 text-sm">
                {slot.externalUrl && (
                  <a
                    className="text-sky-300 hover:underline"
                    href={slot.externalUrl}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {slot.adapterKey.startsWith('mock_') ? 'Preview' : 'Live message'}
                  </a>
                )}
                {(slot.status === 'scheduled' || slot.status === 'retry_wait') && (
                  <button
                    className="rounded-md border border-slate-700 px-3 py-1 hover:border-rose-400 hover:text-rose-300 disabled:opacity-50"
                    disabled={busy === slot.id}
                    onClick={() => void act(slot.id, `/api/slots/${slot.id}`, { method: 'DELETE' })}
                  >
                    Cancel
                  </button>
                )}
                {slot.status === 'uncertain' && (
                  <>
                    <button
                      className="rounded-md border border-slate-700 px-3 py-1 hover:border-emerald-400 hover:text-emerald-300 disabled:opacity-50"
                      disabled={busy === slot.id}
                      title="I checked the platform and the post is there"
                      onClick={() =>
                        void act(slot.id, `/api/slots/${slot.id}/resolve`, {
                          method: 'POST',
                          body: JSON.stringify({ outcome: 'published' }),
                        })
                      }
                    >
                      It was posted
                    </button>
                    <button
                      className="rounded-md border border-slate-700 px-3 py-1 hover:border-amber-400 hover:text-amber-300 disabled:opacity-50"
                      disabled={busy === slot.id}
                      title="I checked the platform and the post is not there"
                      onClick={() =>
                        void act(slot.id, `/api/slots/${slot.id}/resolve`, {
                          method: 'POST',
                          body: JSON.stringify({ outcome: 'retry' }),
                        })
                      }
                    >
                      Not posted, retry
                    </button>
                  </>
                )}
              </div>
            </article>
          ))}
        </div>
      ))}
    </section>
  );
}
