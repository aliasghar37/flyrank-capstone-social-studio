import { randomUUID } from 'node:crypto';
import express from 'express';
import type { Express } from 'express';
import type { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PROFILES } from '@studio/shared';
import { writeWithAi } from '../apps/api/src/generation/ai-writer.js';
import {
  AiUnavailableError,
  createAiClient,
  createGeminiClient,
  type AiClient,
  type AiPrompt,
} from '../apps/api/src/generation/gemini.js';
import { checkNumbers } from '../apps/api/src/generation/grounding.js';
import { buildPrompt } from '../apps/api/src/generation/prompt.js';

// No test here calls the real API.
const databaseUrl = process.env.TEST_DATABASE_URL;
const url = 'https://example.com/blog/ai';
const post = {
  title: 'Why durable queues matter',
  sourceUrl: url,
  contentMarkdown:
    'In 2025 our team lost 1,400 scheduled posts when three Redis nodes restarted. We moved the job store into PostgreSQL.',
};
const good = `Keep the schedule in the database, not in memory. ${url} #backend`;

function reply(text: string) {
  return new Response(
    JSON.stringify({
      candidates: [
        { content: { parts: [{ text: JSON.stringify({ paragraphs: text.split('\n\n') }) }] } },
      ],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 2 },
    }),
  );
}

function gemini(...responses: (() => Response)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const client = createGeminiClient({
    apiKey: 'test-key',
    model: 'test-model',
    retryDelayMs: 0,
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), init: init! });
      return responses[Math.min(calls.length, responses.length) - 1]!();
    },
  });
  return { client, calls };
}

describe('AI is optional', () => {
  it('is off unless both a real key and a model name are set', () => {
    expect(createAiClient({})).toBeNull();
    expect(createAiClient({ apiKey: '', model: 'm' })).toBeNull();
    expect(createAiClient({ apiKey: 'k' })).toBeNull();
    expect(createAiClient({ apiKey: 'k', model: '' })).toBeNull();
    expect(createAiClient({ apiKey: 'replace_me', model: 'm' })).toBeNull();
    expect(createAiClient({ apiKey: 'k', model: 'm' })).toMatchObject({ model: 'm' });
  });
});

describe('Gemini client', () => {
  it('returns the text and token counts, and keeps the key out of the URL', async () => {
    const { client, calls } = gemini(() => reply('Hello'));
    expect(await client.complete({ system: 's', user: 'u' })).toEqual({
      text: 'Hello',
      promptTokens: 10,
      completionTokens: 7,
    });
    expect(calls[0]!.url).toContain('test-model:generateContent');
    expect(calls[0]!.url).not.toContain('test-key');
  });

  it('joins paragraphs with a blank line', async () => {
    const { client } = gemini(() => reply('First.\n\nSecond.\n\n#tag'));
    expect((await client.complete({ system: '', user: '' })).text).toBe(
      'First.\n\nSecond.\n\n#tag',
    );
  });

  it('retries once after a 429, then gives up', async () => {
    const recovered = gemini(
      () => new Response('{}', { status: 429 }),
      () => reply('Hello'),
    );
    expect((await recovered.client.complete({ system: '', user: '' })).text).toBe('Hello');

    const limited = gemini(() => new Response('{}', { status: 429 }));
    await expect(limited.client.complete({ system: '', user: '' })).rejects.toThrow(/rate limit/);
    expect(limited.calls).toHaveLength(2);
  });

  it('does not retry a rejected key', async () => {
    const { client, calls } = gemini(() => new Response('{}', { status: 403 }));
    await expect(client.complete({ system: '', user: '' })).rejects.toBeInstanceOf(
      AiUnavailableError,
    );
    expect(calls).toHaveLength(1);
  });

  it('treats an answer that is not the expected JSON as unavailable', async () => {
    const { client } = gemini(() => new Response(JSON.stringify({ candidates: [] })));
    await expect(client.complete({ system: '', user: '' })).rejects.toThrow(/unusable/);
  });
});

describe('number check', () => {
  it('blocks a planted statistic', () => {
    expect(checkNumbers('We cut failures by 73%.', post)).toEqual([
      {
        rule: 'number_not_in_source',
        actual: '73',
        message: 'The number 73 is not in the source post',
      },
    ]);
  });

  it('accepts numbers from the post, whatever their format', () => {
    expect(checkNumbers('In 2025, 1400 posts and 3 nodes were lost.', post)).toEqual([]);
  });

  it('reads numbers written as words', () => {
    const words = { ...post, contentMarkdown: 'It took 24 minutes for 1,400 posts in two groups.' };
    expect(
      checkNumbers('Twenty-four minutes, one thousand four hundred posts, 2 groups.', words),
    ).toEqual([]);
    expect(checkNumbers('It took thirty-five minutes.', words)).toMatchObject([
      { actual: '35', message: 'The number thirty five is not in the source post' },
    ]);
    expect(checkNumbers('Three. Five hundred people came.', words)).toMatchObject([
      { actual: '3' },
      { actual: '500' },
    ]);
  });

  it('does not treat the word "one" as a statistic', () => {
    expect(checkNumbers('Tests ran one after another.', post)).toEqual([]);
  });

  it('ignores links, hashtags and list markers', () => {
    expect(checkNumbers('1. First\n2. Second https://x.com/99 #web3', post)).toEqual([]);
  });
});

describe('AI writer', () => {
  it('builds the prompt from the same profile the validator uses', () => {
    const { system, user } = buildPrompt({ post, profile: PROFILES.linkedin, previous: 'Old' });
    expect(system).toContain('300 to 1500');
    expect(system).toContain(url);
    expect(user).toContain(post.contentMarkdown);
    expect(user).toContain('Old');
  });

  it('sends the broken rules back once and accepts the repaired text', async () => {
    const { client, calls } = gemini(
      () => reply(`We lost 99 posts. ${url} #a #b #c`),
      () => reply(good),
    );
    const draft = await writeWithAi(client, post, PROFILES.x);
    expect(draft).toMatchObject({
      body: good,
      attempts: 2,
      promptTokens: 20,
      completionTokens: 14,
      validation: { passed: true },
    });
    expect(String(calls[1]!.init.body)).toContain('hashtag_count');
    expect(String(calls[1]!.init.body)).toContain('number_not_in_source');
  });
});

describe.skipIf(!databaseUrl)('generation API with AI', () => {
  let app: Express;
  let pool: Pool;
  let answer: (prompt: AiPrompt) => string;
  const prompts: AiPrompt[] = [];
  const ai: AiClient = {
    engine: 'gemini',
    model: 'test-model',
    async complete(prompt) {
      prompts.push(prompt);
      return { text: answer(prompt), promptTokens: 10, completionTokens: 5 };
    },
  };

  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    ({ pool } = await import('../apps/api/src/db/pool.js'));
    const { requireOwner } = await import('../apps/api/src/middleware/auth.js');
    const { errorHandler } = await import('../apps/api/src/middleware/error-handler.js');
    const { createPostsRepository } = await import('../apps/api/src/repositories/posts.js');
    const { createVariantsRepository } = await import('../apps/api/src/repositories/variants.js');
    const { createPostsRouter } = await import('../apps/api/src/routes/posts.js');
    const { createVariantsRouter } = await import('../apps/api/src/routes/variants.js');
    const { createIngestService } = await import('../apps/api/src/services/ingest-service.js');
    const { createGenerationService } =
      await import('../apps/api/src/services/generation-service.js');
    const posts = createPostsRepository(pool);
    app = express();
    app.use(express.json());
    app.use('/api', requireOwner, createPostsRouter({ ingest: createIngestService(posts) }));
    const generation = createGenerationService({
      posts,
      variants: createVariantsRepository(pool),
      enabledPlatforms: ['x'],
      ai,
    });
    app.use('/api', requireOwner, createVariantsRouter({ generation }));
    app.use(errorHandler);
  });

  beforeEach(() => {
    prompts.length = 0;
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function createPost(): Promise<string> {
    const res = await request(app)
      .post('/api/posts')
      .send({
        markdown: `# AI run ${randomUUID()}\n\nKeeping every slot as a database row means a restart only delays the next publish.`,
        canonicalUrl: url,
      });
    return res.body.post.id;
  }

  const generate = (id: string, query = '') =>
    request(app).post(`/api/posts/${id}/generate${query}`).send();
  const runs = async (id: string) =>
    (await request(app).get(`/api/posts/${id}/generation-runs`)).body.runs;

  it('stores valid AI text as a draft, with model and tokens in the run log', async () => {
    answer = () => good;
    const id = await createPost();
    const res = await generate(id);
    expect(res.status).toBe(201);
    expect(res.body.variants[0]).toMatchObject({ origin: 'ai', status: 'draft', body: good });
    expect(res.body.fallbacks).toBeUndefined();
    expect((await runs(id))[0]).toMatchObject({
      engine: 'gemini',
      model: 'test-model',
      attempts: 1,
      promptTokens: 10,
      completionTokens: 5,
      outcome: 'stored',
    });
  });

  it('gives the current draft to the model when regenerating', async () => {
    answer = () => good;
    const id = await createPost();
    await generate(id);
    answer = () => `A restart should only delay a post, never lose it. ${url} #databases`;
    const res = await generate(id, '?regenerate=true');
    expect(prompts.at(-1)!.user).toContain(good);
    expect(res.body.variants[0].body).not.toBe(good);
  });

  it('uses the template when AI text keeps breaking a rule, and logs the blocked text', async () => {
    answer = () => `We cut failures by 73%. ${url}`;
    const id = await createPost();
    const res = await generate(id);
    expect(res.body.variants[0].origin).toBe('template');
    expect(res.body.fallbacks).toEqual([
      { platform: 'x', reason: 'AI text broke: number_not_in_source' },
    ]);
    const blocked = (await runs(id)).find((r: { outcome: string }) => r.outcome === 'blocked');
    expect(blocked).toMatchObject({ engine: 'gemini', attempts: 2 });
    expect(blocked.violations[0].rule).toBe('number_not_in_source');
  });

  it('keeps the current AI draft when a regenerate cannot reach the AI', async () => {
    answer = () => good;
    const id = await createPost();
    await generate(id);
    answer = () => {
      throw new AiUnavailableError('Gemini rate limit reached', true);
    };
    const res = await generate(id, '?regenerate=true');
    expect(res.body.variants).toEqual([]);
    expect(res.body.skipped).toEqual([
      { platform: 'x', reason: 'Kept the current AI draft (Gemini rate limit reached)' },
    ]);
    const all = (await request(app).get(`/api/posts/${id}/variants`)).body.variants;
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ body: good, status: 'draft' });
  });

  it('uses the template when the AI service is down', async () => {
    answer = () => {
      throw new AiUnavailableError('Gemini rate limit reached', true);
    };
    const res = await generate(await createPost());
    expect(res.status).toBe(201);
    expect(res.body.variants[0].origin).toBe('template');
    expect(res.body.fallbacks[0].reason).toBe('Gemini rate limit reached');
  });
});
