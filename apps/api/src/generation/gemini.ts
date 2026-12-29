import { z } from 'zod';

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const TIMEOUT_MS = 20_000;
const RETRY_DELAY_MS = 1_000;

export class AiUnavailableError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

export interface AiPrompt {
  system: string;
  user: string;
}

export interface AiAnswer {
  text: string;
  promptTokens: number;
  completionTokens: number;
}

export interface AiClient {
  readonly engine: string;
  readonly model: string;
  complete(prompt: AiPrompt): Promise<AiAnswer>;
}

const responseSchema = z.object({
  candidates: z
    .array(
      z.object({
        content: z.object({ parts: z.array(z.object({ text: z.string().optional() })) }).optional(),
        finishReason: z.string().optional(),
      }),
    )
    .optional(),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().optional(),
      candidatesTokenCount: z.number().int().optional(),
      thoughtsTokenCount: z.number().int().optional(),
    })
    .optional(),
});
// Paragraphs come as a list, because the model often ignores a request for blank lines.
const answerSchema = z.object({ paragraphs: z.array(z.string().trim()).min(1) });

/** Returns null unless both a real key and a model name are set, so AI stays optional. */
export function createAiClient(settings: { apiKey?: string; model?: string }): AiClient | null {
  const { apiKey, model } = settings;
  if (!apiKey || !model || /replace/i.test(apiKey)) return null;
  return createGeminiClient({ apiKey, model });
}

export function createGeminiClient(options: {
  apiKey: string;
  model: string;
  fetchImpl?: typeof fetch;
  retryDelayMs?: number;
}): AiClient {
  const fetchImpl = options.fetchImpl ?? fetch;

  async function request(prompt: AiPrompt): Promise<AiAnswer> {
    let response: Response;
    let payload: unknown;
    try {
      response = await fetchImpl(`${API_BASE}/${options.model}:generateContent`, {
        method: 'POST',
        // The key goes in a header, never in the URL, so it cannot end up in a log line.
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': options.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: prompt.system }] },
          contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
          generationConfig: {
            temperature: 1,
            maxOutputTokens: 4096,
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: { paragraphs: { type: 'ARRAY', items: { type: 'STRING' } } },
              required: ['paragraphs'],
            },
          },
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      payload = await response.json().catch(() => null);
    } catch (error) {
      const reason =
        (error as Error).name === 'TimeoutError' ? 'timed out' : 'could not be reached';
      throw new AiUnavailableError(`Gemini ${reason}`, true);
    }

    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      const reason = response.status === 429 ? 'rate limit reached' : `returned ${response.status}`;
      throw new AiUnavailableError(`Gemini ${reason}`, retryable);
    }

    const parsed = responseSchema.safeParse(payload);
    const raw = parsed.data?.candidates?.[0]?.content?.parts.map((p) => p.text ?? '').join('');
    const answer = answerSchema.safeParse(parseJson(raw));
    const text = answer.data?.paragraphs.filter(Boolean).join('\n\n');
    if (!text) throw new AiUnavailableError('Gemini returned an unusable answer', true);

    const usage = parsed.data?.usageMetadata;
    return {
      text,
      promptTokens: usage?.promptTokenCount ?? 0,
      completionTokens: (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0),
    };
  }

  return {
    engine: 'gemini',
    model: options.model,
    async complete(prompt) {
      try {
        return await request(prompt);
      } catch (error) {
        if (!(error instanceof AiUnavailableError) || !error.retryable) throw error;
        await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? RETRY_DELAY_MS));
        return request(prompt);
      }
    },
  };
}

function parseJson(text: string | undefined): unknown {
  try {
    return JSON.parse(text ?? '');
  } catch {
    return null;
  }
}
