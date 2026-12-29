'use client';

import { useCallback, useEffect, useState } from 'react';
import { PLATFORMS, PROFILES, type Platform } from '@studio/shared';
import { api, ApiError, describeError } from '../../../lib/api';
import { VariantCard, type Variant } from './variant-card';

interface Post {
  id: string;
  title: string;
  sourceType: string;
  sourceUrl: string | null;
  contentMarkdown: string;
}

interface Violation {
  rule: string;
  message: string;
}

const button =
  'rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50';
const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 focus:border-sky-400 focus:outline-none';

export function ViolationList({ violations }: { violations: Violation[] }) {
  return (
    <ul className="mt-1 list-disc pl-5 text-xs text-rose-300">
      {violations.map((v, i) => (
        <li key={i}>
          <span className="font-mono">{v.rule}</span>: {v.message}
        </li>
      ))}
    </ul>
  );
}

export function PostStudio({ postId }: { postId: string }) {
  const [post, setPost] = useState<Post | null>(null);
  const [variants, setVariants] = useState<Variant[]>([]);
  const [adapters, setAdapters] = useState<Partial<Record<Platform, string>>>({});
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<{ platform: string; violations: Violation[] }[]>([]);
  const [skipped, setSkipped] = useState<{ platform: string; reason: string }[]>([]);
  const [fallbacks, setFallbacks] = useState<{ platform: string; reason: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [showSource, setShowSource] = useState(false);
  const [showOld, setShowOld] = useState(false);

  const [manualPlatform, setManualPlatform] = useState<Platform>('x');
  const [manualBody, setManualBody] = useState('');
  const [manualError, setManualError] = useState<{ text: string; violations: Violation[] } | null>(
    null,
  );

  const loadVariants = useCallback(async () => {
    const res = await api<{ variants: Variant[] }>(`/api/posts/${postId}/variants`);
    setVariants(res.variants);
  }, [postId]);

  useEffect(() => {
    Promise.all([
      api<{ post: Post }>(`/api/posts/${postId}`).then((res) => setPost(res.post)),
      api<{ adapters: Partial<Record<Platform, string>> }>('/api/platforms').then((res) =>
        setAdapters(res.adapters),
      ),
      loadVariants(),
    ]).catch((e) => setError(describeError(e)));
  }, [postId, loadVariants]);

  async function generate(regenerate: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await api<{
        blocked: { platform: string; violations: Violation[] }[];
        skipped: { platform: string; reason: string }[];
        fallbacks?: { platform: string; reason: string }[];
      }>(`/api/posts/${postId}/generate${regenerate ? '?regenerate=true' : ''}`, {
        method: 'POST',
      });
      setBlocked(res.blocked);
      setSkipped(res.skipped);
      setFallbacks(res.fallbacks ?? []);
      await loadVariants();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'LIVE_VARIANTS_EXIST') {
        if (confirm('This post already has variants. Replace the drafts? Approved ones are kept.'))
          await generate(true);
      } else setError(describeError(e));
    } finally {
      setBusy(false);
    }
  }

  async function addManual(event: React.FormEvent) {
    event.preventDefault();
    setManualError(null);
    try {
      await api(`/api/posts/${postId}/variants`, {
        method: 'POST',
        body: JSON.stringify({ platform: manualPlatform, body: manualBody }),
      });
      setManualBody('');
      await loadVariants();
    } catch (e) {
      setManualError({
        text: describeError(e),
        violations: e instanceof ApiError ? (e.details as Violation[]).filter((d) => d.rule) : [],
      });
    }
  }

  if (error && !post) return <p className="text-rose-300">{error}</p>;
  if (!post) return <p className="text-slate-500">Loading…</p>;

  const live = variants.filter((v) => v.status !== 'rejected');
  const old = variants.filter((v) => v.status === 'rejected').reverse();
  const card = (variant: Variant) => (
    <VariantCard
      key={variant.id}
      variant={variant}
      defaultAdapter={adapters[variant.platform as Platform] ?? ''}
      adapterOptions={[...new Set(Object.values(adapters))]}
      onChange={loadVariants}
    />
  );
  const profile = PROFILES[manualPlatform];

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-col gap-2">
        <p className="text-xs uppercase tracking-widest text-slate-500">Post · {post.sourceType}</p>
        <h1 className="text-3xl font-semibold text-white">{post.title}</h1>
        {post.sourceUrl && (
          <a className="text-sm text-sky-300 hover:underline" href={post.sourceUrl}>
            {post.sourceUrl}
          </a>
        )}
        <button
          className="self-start text-xs text-slate-400 hover:text-white"
          onClick={() => setShowSource(!showSource)}
        >
          {showSource ? 'Hide' : 'Show'} stored source
        </button>
        {showSource && (
          <pre className="max-h-64 overflow-auto whitespace-pre-wrap rounded-lg border border-slate-800 bg-slate-900 p-4 text-xs text-slate-300">
            {post.contentMarkdown}
          </pre>
        )}
      </header>

      <section className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-6">
        <h2 className="text-lg font-medium text-white">2. Generate variants</h2>
        <p className="text-sm text-slate-400">
          One variant per enabled platform, made from the stored post only. Each one is checked
          against its platform&apos;s rules before it is saved.
        </p>
        <button
          className={`${button} self-start`}
          disabled={busy}
          onClick={() => void generate(false)}
        >
          {busy ? 'Generating…' : live.length ? 'Regenerate drafts' : 'Generate variants'}
        </button>
        {error && <p className="text-sm text-rose-300">{error}</p>}
        {blocked.length > 0 &&
          blocked.every((b) => b.violations.every((v) => v.rule === 'min_length')) &&
          variants.length === 0 && (
            <p className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-200">
              The post is too short to make a variant for any platform. Add a longer post (a few
              paragraphs) from the home page, or write a variant by hand below.
            </p>
          )}
        {skipped.length > 0 && (
          <div className="rounded-lg border border-slate-700 p-3 text-sm text-slate-300">
            <p>Not changed:</p>
            <ul className="mt-1 list-disc pl-5 text-xs">
              {skipped.map((s) => (
                <li key={s.platform}>
                  <span className="capitalize">{s.platform}</span>: {s.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {fallbacks.length > 0 && (
          <div className="rounded-lg border border-amber-400/30 bg-amber-400/5 p-3 text-sm text-amber-200">
            <p>AI text was not used here, so the template wrote it instead:</p>
            <ul className="mt-1 list-disc pl-5 text-xs">
              {fallbacks.map((f) => (
                <li key={f.platform}>
                  <span className="capitalize">{f.platform}</span>: {f.reason}
                </li>
              ))}
            </ul>
          </div>
        )}
        {blocked.map((b) => (
          <div key={b.platform} className="rounded-lg border border-rose-400/30 bg-rose-400/5 p-3">
            <p className="text-sm text-rose-200">
              Blocked for <span className="capitalize">{b.platform}</span>, not saved:
            </p>
            <ViolationList violations={b.violations} />
          </div>
        ))}
      </section>

      <section className="flex flex-col gap-4">
        <h2 className="text-lg font-medium text-white">3. Review and schedule</h2>
        {live.length === 0 && (
          <p className="text-sm text-slate-500">
            No current variants. Generate them or write one below.
          </p>
        )}
        <div className="grid gap-4 md:grid-cols-2">{live.map(card)}</div>
        {old.length > 0 && (
          <div className="flex flex-col gap-4">
            <button
              className="self-start text-sm text-slate-400 hover:text-white"
              onClick={() => setShowOld(!showOld)}
            >
              {showOld ? 'Hide' : 'Show'} replaced and rejected variants ({old.length})
            </button>
            {showOld && <div className="grid gap-4 md:grid-cols-2">{old.map(card)}</div>}
          </div>
        )}
      </section>

      <form
        onSubmit={addManual}
        className="flex flex-col gap-3 rounded-2xl border border-slate-800 bg-slate-900/60 p-6"
      >
        <h2 className="text-lg font-medium text-white">Write a variant by hand</h2>
        <p className="text-sm text-slate-400">
          Goes through the same validator. Try one that breaks a rule: the error names it.
        </p>
        <div className="flex items-center gap-3 text-sm">
          <select
            className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-2"
            value={manualPlatform}
            onChange={(e) => setManualPlatform(e.target.value as Platform)}
          >
            {PLATFORMS.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          <span className="text-slate-500">
            {profile.minChars}–{profile.maxChars} chars, {profile.hashtags.min}–
            {profile.hashtags.max} hashtags · {manualBody.length} now
          </span>
        </div>
        <textarea
          className={`${input} min-h-28`}
          required
          value={manualBody}
          onChange={(e) => setManualBody(e.target.value)}
        />
        {manualError && (
          <div>
            <p className="text-sm text-rose-300">{manualError.text}</p>
            <ViolationList violations={manualError.violations} />
          </div>
        )}
        <button className={`${button} self-start`}>Add variant</button>
      </form>
    </div>
  );
}
