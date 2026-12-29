'use client';

import { useCallback, useEffect, useState } from 'react';
import { PROFILES, type Platform } from '@studio/shared';
import { api, ApiError, describeError, formatTime, statusClass } from '../../../lib/api';
import { ViolationList } from './post-studio';

export interface Variant {
  id: string;
  platform: string;
  body: string;
  hashtags: string[];
  status: string;
  origin: string;
  rejectionReason: string | null;
}

interface Slot {
  id: string;
  status: string;
  adapterKey: string;
  scheduledAt: string;
  externalUrl: string | null;
  lastError: string | null;
}

/** Local time for <input type="datetime-local">, two minutes from now. */
function inTwoMinutes(): string {
  const d = new Date(Date.now() + 2 * 60 * 1000);
  d.setSeconds(0, 0);
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function adapterLabel(key: string): string {
  const labels: Record<string, string> = {
    discord: 'Discord',
    telegram: 'Telegram',
    mock_telegram: 'Telegram',
    mock_x: 'X',
    mock_linkedin: 'LinkedIn',
  };
  return labels[key] ?? key;
}

const small =
  'rounded-md border border-slate-700 px-3 py-1 text-sm hover:border-sky-400 hover:text-sky-300 disabled:opacity-50';

export function VariantCard(props: {
  variant: Variant;
  defaultAdapter: string;
  adapterOptions: string[];
  onChange: () => Promise<void>;
}) {
  const { variant } = props;
  const profile = PROFILES[variant.platform as Platform];
  const [slots, setSlots] = useState<Slot[]>([]);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(variant.body);
  const [when, setWhen] = useState(inTwoMinutes);
  const [adapter, setAdapter] = useState(props.defaultAdapter);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string; violations?: [] } | null>(
    null,
  );

  const { onChange } = props;
  const loadSlots = useCallback(async () => {
    const res = await api<{ variant: Variant; slots: Slot[] }>(`/api/variants/${variant.id}`);
    setSlots(res.slots);
    // The worker publishes in the background, so the status can change without a click here.
    if (res.variant.status !== variant.status) await onChange();
  }, [variant.id, variant.status, onChange]);

  useEffect(() => {
    // A failed refresh (API restarting, laptop asleep) is skipped; the next one tries again.
    const refresh = () => void loadSlots().catch(() => undefined);
    refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [loadSlots]);

  useEffect(() => setDraft(variant.body), [variant.body]);

  async function run(action: () => Promise<unknown>, success: string) {
    setBusy(true);
    setMessage(null);
    try {
      await action();
      setMessage({ ok: true, text: success });
      await props.onChange();
      await loadSlots();
      return true;
    } catch (e) {
      setMessage({
        ok: false,
        text: describeError(e),
        violations:
          e instanceof ApiError
            ? (e.details.filter((d) => (d as { rule?: string }).rule) as [])
            : [],
      });
      return false;
    } finally {
      setBusy(false);
    }
  }

  const post = (path: string, body?: unknown) =>
    api(path, { method: 'POST', body: body ? JSON.stringify(body) : undefined });

  const active = slots.find((s) => !['cancelled', 'failed'].includes(s.status));
  const length = variant.body.length;

  return (
    <article className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/40 p-5">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <h3 className="font-medium capitalize text-slate-100">{variant.platform}</h3>
          <span className={statusClass(variant.status)}>{variant.status}</span>
        </div>
        <span
          className={`text-xs ${profile && length > profile.maxChars ? 'text-rose-300' : 'text-slate-500'}`}
        >
          {length}/{profile?.maxChars ?? '?'} chars · {variant.origin}
        </span>
      </div>

      {editing ? (
        <textarea
          className="min-h-32 w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
      ) : (
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-slate-300">{variant.body}</p>
      )}
      {variant.rejectionReason && (
        <p className="text-xs text-rose-300">Rejected: {variant.rejectionReason}</p>
      )}

      <div className="flex flex-wrap gap-2">
        {editing ? (
          <>
            <button
              className={small}
              disabled={busy}
              onClick={() =>
                void run(
                  () =>
                    api(`/api/variants/${variant.id}`, {
                      method: 'PATCH',
                      body: JSON.stringify({ body: draft }),
                    }),
                  'Saved. It is a draft again and needs a new approval.',
                ).then((ok) => ok && setEditing(false))
              }
            >
              Save
            </button>
            <button className={small} onClick={() => setEditing(false)}>
              Cancel
            </button>
          </>
        ) : (
          <>
            {variant.status === 'draft' && (
              <>
                <button
                  className={small}
                  disabled={busy}
                  onClick={() =>
                    void run(() => post(`/api/variants/${variant.id}/approve`), 'Approved.')
                  }
                >
                  Approve
                </button>
                <button
                  className={small}
                  disabled={busy}
                  onClick={() => {
                    const reason = prompt('Reason for rejecting (optional)') ?? undefined;
                    void run(
                      () =>
                        post(`/api/variants/${variant.id}/reject`, reason ? { reason } : undefined),
                      'Rejected.',
                    );
                  }}
                >
                  Reject
                </button>
              </>
            )}
            {variant.status !== 'published' && (
              <button className={small} onClick={() => setEditing(true)}>
                Edit
              </button>
            )}
          </>
        )}
      </div>

      {variant.status !== 'published' && variant.status !== 'rejected' && !active && (
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3 text-sm">
          <input
            type="datetime-local"
            className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1"
            value={when}
            onChange={(e) => setWhen(e.target.value)}
          />
          <select
            className="rounded-md border border-slate-700 bg-slate-900 px-2 py-1"
            value={adapter}
            onChange={(e) => setAdapter(e.target.value)}
          >
            {props.adapterOptions.map((a) => (
              <option key={a} value={a}>
                {adapterLabel(a)}
                {a.startsWith('mock_') ? ' (mock)' : ''}
              </option>
            ))}
          </select>
          <button
            className={small}
            disabled={busy}
            onClick={() =>
              void run(
                () =>
                  post(`/api/variants/${variant.id}/schedule`, {
                    scheduledAt: new Date(when).toISOString(),
                    adapter,
                  }),
                'Scheduled.',
              )
            }
          >
            Schedule
          </button>
          <button
            className={small}
            disabled={busy}
            title="Schedules it 5 seconds from now; the worker publishes it"
            onClick={() =>
              void run(
                () =>
                  post(`/api/variants/${variant.id}/schedule`, {
                    scheduledAt: new Date(Date.now() + 5000).toISOString(),
                    adapter,
                  }),
                'Sending in a few seconds…',
              )
            }
          >
            Post now
          </button>
          {variant.status === 'draft' && (
            <span className="text-xs text-slate-500">Drafts are refused until approved.</span>
          )}
        </div>
      )}

      {active?.status === 'published' && (
        <p className="rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-3 py-2 text-sm text-emerald-200">
          ✓ Posted to {adapterLabel(active.adapterKey)}
          {active.adapterKey.startsWith('mock_') ? ' (mock)' : ''}
        </p>
      )}

      {active && (
        <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3 text-sm">
          <span className={statusClass(active.status)}>{active.status}</span>
          <span className="text-slate-400">
            {formatTime(active.scheduledAt)} via{' '}
            <span className="font-mono">{active.adapterKey}</span>
          </span>
          {active.externalUrl && (
            <a
              className="text-sky-300 hover:underline"
              href={active.externalUrl}
              target="_blank"
              rel="noreferrer"
            >
              {active.adapterKey.startsWith('mock_') ? 'Preview' : 'Live message'}
            </a>
          )}
          {(active.status === 'scheduled' || active.status === 'retry_wait') && (
            <button
              className={small}
              disabled={busy}
              onClick={() =>
                void run(
                  () => api(`/api/slots/${active.id}`, { method: 'DELETE' }),
                  'Slot cancelled.',
                )
              }
            >
              Cancel slot
            </button>
          )}
          {active.lastError && <p className="w-full text-xs text-amber-300">{active.lastError}</p>}
        </div>
      )}

      {message && (
        <div>
          <p className={`text-sm ${message.ok ? 'text-emerald-300' : 'text-rose-300'}`}>
            {message.text}
          </p>
          {message.violations && message.violations.length > 0 && (
            <ViolationList violations={message.violations} />
          )}
        </div>
      )}
    </article>
  );
}
