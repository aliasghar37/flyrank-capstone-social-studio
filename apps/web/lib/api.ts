export const apiUrl = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:4000';

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly details: unknown[],
  ) {
    super(message);
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${apiUrl}${path}`, {
    ...init,
    headers: init?.body ? { 'content-type': 'application/json' } : undefined,
    cache: 'no-store',
  });
  const body = (await res.json()) as T & {
    error?: { code: string; message: string; details?: unknown[] };
  };
  if (!res.ok) {
    throw new ApiError(
      body.error?.message ?? `Request failed with ${res.status}`,
      res.status,
      body.error?.code ?? 'UNKNOWN',
      body.error?.details ?? [],
    );
  }
  return body;
}

/** "409 VARIANT_NOT_APPROVED: ..." so the status code the API returned is visible. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) return `${error.status} ${error.code}: ${error.message}`;
  return (error as Error).message;
}

export function formatTime(value: string | null): string {
  return value ? new Date(value).toLocaleString() : '—';
}

const tones: Record<string, string> = {
  published: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  succeeded: 'border-emerald-400/30 bg-emerald-400/10 text-emerald-300',
  scheduled: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  publishing: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  request_sent: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  started: 'border-sky-400/30 bg-sky-400/10 text-sky-300',
  retry_wait: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  failed_retryable: 'border-amber-400/30 bg-amber-400/10 text-amber-300',
  uncertain: 'border-fuchsia-400/30 bg-fuchsia-400/10 text-fuchsia-300',
  failed: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
  failed_permanent: 'border-rose-400/30 bg-rose-400/10 text-rose-300',
};

export function statusClass(status: string): string {
  return `inline-block rounded-full border px-2 py-0.5 text-xs font-medium ${
    tones[status] ?? 'border-slate-600 bg-slate-800 text-slate-400'
  }`;
}
