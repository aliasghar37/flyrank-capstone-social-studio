import { PublishError } from '@studio/shared';

export const REQUEST_TIMEOUT_MS = 10_000;

// Errors raised before any bytes reach the platform. Safe to retry.
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH']);

export interface JsonResponse {
  status: number;
  headers: Headers;
  body: unknown;
}

/**
 * POSTs JSON and returns the parsed response. Network problems are turned into a
 * PublishError. The URL is never put in an error message because it can hold a secret.
 */
export async function postJson(
  url: string,
  payload: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<JsonResponse> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const code = (error as { cause?: { code?: string } }).cause?.code;
    if (code && NOT_SENT_CODES.has(code)) {
      throw new PublishError(`Could not connect (${code})`, 'retryable');
    }
    // Timeout or connection reset: the platform may already have the message.
    const name = (error as Error).name;
    throw new PublishError(`No response from the platform (${code ?? name})`, 'ambiguous');
  }

  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // Some error responses are not JSON.
  }
  return { status: response.status, headers: response.headers, body };
}

/** Maps a non-2xx status to a PublishError, following spec 14.4. */
export function errorForStatus(
  status: number,
  message: string,
  retryAfterMs?: number,
): PublishError {
  if (status === 429) {
    return new PublishError(message, 'retryable', { httpStatus: status, retryAfterMs });
  }
  if (status >= 500) return new PublishError(message, 'retryable', { httpStatus: status });
  return new PublishError(message, 'permanent', { httpStatus: status });
}

export function secondsToMs(value: unknown): number | undefined {
  const seconds = typeof value === 'string' ? Number(value) : value;
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1000)
    : undefined;
}
