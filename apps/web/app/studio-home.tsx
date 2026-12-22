'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { api, ApiError, describeError, formatTime } from '../lib/api';

interface PostSummary {
  id: string;
  title: string;
  sourceType: string;
  sourceUrl: string | null;
  createdAt: string;
}

const input =
  'w-full rounded-lg border border-slate-700 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder:text-slate-600 focus:border-sky-400 focus:outline-none';
const button =
  'rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-slate-950 hover:bg-sky-400 disabled:opacity-50';

export function StudioHome() {
  const router = useRouter();
  const [mode, setMode] = useState<'markdown' | 'url'>('markdown');
  const [title, setTitle] = useState('');
  const [markdown, setMarkdown] = useState('');
  const [canonicalUrl, setCanonicalUrl] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [posts, setPosts] = useState<PostSummary[]>([]);

  useEffect(() => {
    api<{ posts: PostSummary[] }>('/api/posts')
      .then((res) => setPosts(res.posts))
      .catch((e) => setError(describeError(e)));
  }, []);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const body =
      mode === 'url'
        ? { url }
        : {
            markdown,
            ...(title ? { title } : {}),
            ...(canonicalUrl ? { canonicalUrl } : {}),
          };
    try {
      const res = await api<{ post: { id: string } }>('/api/posts', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      router.push(`/posts/${res.post.id}`);
    } catch (e) {
      // Same content again: open the stored post instead of failing.
      const existing = e instanceof ApiError && (e.details[0] as { postId?: string })?.postId;
      if (existing) router.push(`/posts/${existing}`);
      else setError(describeError(e));
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-8 lg:grid-cols-[3fr_2fr]">
      <form
        onSubmit={submit}
        className="flex flex-col gap-4 rounded-2xl border border-slate-800 bg-slate-900/60 p-6"
      >
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-medium text-white">1. Add a blog post</h2>
          <div className="flex rounded-lg border border-slate-700 text-sm">
            {(['markdown', 'url'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                className={`px-3 py-1 ${mode === m ? 'bg-slate-700 text-white' : 'text-slate-400'}`}
              >
                {m === 'url' ? 'From URL' : 'Paste Markdown'}
              </button>
            ))}
          </div>
        </div>

        {mode === 'url' ? (
          <input
            className={input}
            type="url"
            required
            placeholder="https://example.com/blog/my-post"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        ) : (
          <>
            <input
              className={input}
              placeholder="Title (optional, otherwise taken from the first heading)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
            <textarea
              className={`${input} min-h-48 font-mono`}
              required
              placeholder={'# My post\n\nThe body of the post in Markdown.'}
              value={markdown}
              onChange={(e) => setMarkdown(e.target.value)}
            />
            <input
              className={input}
              type="url"
              placeholder="Canonical URL (optional, used as the link in variants)"
              value={canonicalUrl}
              onChange={(e) => setCanonicalUrl(e.target.value)}
            />
          </>
        )}

        {error && <p className="text-sm text-rose-300">{error}</p>}
        <button className={`${button} self-start`} disabled={busy}>
          {busy ? 'Saving…' : 'Save post'}
        </button>
      </form>

      <section className="flex flex-col gap-3">
        <h2 className="text-sm font-medium uppercase tracking-widest text-slate-500">
          Recent posts
        </h2>
        {posts.length === 0 && <p className="text-sm text-slate-500">No posts yet.</p>}
        <ul className="flex max-h-[28rem] flex-col gap-2 overflow-y-auto pr-1">
          {posts.map((post) => (
            <li key={post.id}>
              <Link
                href={`/posts/${post.id}`}
                className="block rounded-xl border border-slate-800 bg-slate-900/40 px-4 py-3 hover:border-sky-400/40"
              >
                <p className="truncate text-sm font-medium text-slate-200">{post.title}</p>
                <p className="text-xs text-slate-500">
                  {post.sourceType} · {formatTime(post.createdAt)}
                </p>
              </Link>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
