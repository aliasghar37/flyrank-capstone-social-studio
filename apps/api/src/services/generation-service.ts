import { extractHashtags, PROFILES, validateVariant } from '@studio/shared';
import type { Platform, ValidationResult, Violation } from '@studio/shared';
import { writeWithAi } from '../generation/ai-writer.js';
import { AiUnavailableError, type AiClient } from '../generation/gemini.js';
import { generateTemplate } from '../generation/template.js';
import { HttpError } from '../lib/http-error.js';
import { logger } from '../lib/logger.js';
import { constraintViolation } from './constraint-error.js';
import type { PostRecord, PostsRepository } from '../repositories/posts.js';
import type {
  NewGenerationRun,
  VariantRecord,
  VariantsRepository,
} from '../repositories/variants.js';
import { LiveVariantExistsError } from '../repositories/variants.js';

export interface GenerationResult {
  variants: VariantRecord[];
  blocked: { platform: Platform; violations: Violation[] }[];
  skipped: { platform: Platform; reason: string }[];
  /** Platforms where AI was on but the template was used instead. Absent when there are none. */
  fallbacks?: { platform: Platform; reason: string }[];
}

interface Draft {
  body: string;
  validation: ValidationResult;
  origin: 'ai' | 'template';
  run: NewGenerationRun;
  fallback?: string;
}

interface Outcome {
  variant?: VariantRecord;
  blocked?: GenerationResult['blocked'][number];
  skipped?: GenerationResult['skipped'][number];
  fallback?: { platform: Platform; reason: string };
}

export function createGenerationService(deps: {
  posts: PostsRepository;
  variants: VariantsRepository;
  enabledPlatforms: readonly Platform[];
  /** Optional. Without it every variant comes from the templates. */
  ai?: AiClient | null;
}) {
  async function loadPost(ownerId: string, postId: string): Promise<PostRecord> {
    const post = await deps.posts.findById(ownerId, postId);
    if (!post) throw new HttpError(404, 'POST_NOT_FOUND', 'Post not found');
    return post;
  }

  function checkPlatform(platform: string): Platform {
    if (!deps.enabledPlatforms.includes(platform as Platform)) {
      throw new HttpError(400, 'PLATFORM_NOT_ENABLED', `Platform "${platform}" is not enabled`, [
        { enabled: deps.enabledPlatforms },
      ]);
    }
    return platform as Platform;
  }

  /** AI text when it is configured and passes every check, otherwise the template. */
  async function write(
    ownerId: string,
    post: PostRecord,
    platform: Platform,
    previous?: string,
  ): Promise<Draft> {
    const profile = PROFILES[platform];
    const run = { postId: post.id, ownerId, platform };
    const started = Date.now();
    let fallback: string | undefined;

    if (deps.ai) {
      try {
        const draft = await writeWithAi(deps.ai, post, profile, previous);
        const aiRun: NewGenerationRun = {
          ...run,
          engine: deps.ai.engine,
          model: deps.ai.model,
          attempts: draft.attempts,
          promptTokens: draft.promptTokens,
          completionTokens: draft.completionTokens,
          latencyMs: Date.now() - started,
        };
        if (draft.validation.passed) {
          return { body: draft.body, validation: draft.validation, origin: 'ai', run: aiRun };
        }
        await deps.variants.logBlocked(aiRun, draft.validation.violations);
        const rules = draft.validation.violations.map((v) => v.rule);
        fallback = `AI text broke: ${[...new Set(rules)].join(', ')}`;
      } catch (error) {
        if (!(error instanceof AiUnavailableError)) throw error;
        logger.warn({ platform, reason: error.message }, 'AI generation failed, using template');
        fallback = error.message;
      }
    }

    const templateStarted = Date.now();
    const body = generateTemplate(post, profile);
    return {
      body,
      validation: validateVariant(body, profile, { sourceUrl: post.sourceUrl }),
      origin: 'template',
      run: { ...run, engine: 'template', latencyMs: Date.now() - templateStarted },
      fallback,
    };
  }

  async function generateOne(
    ownerId: string,
    post: PostRecord,
    platform: Platform,
    current?: VariantRecord,
  ): Promise<Outcome> {
    if (current && current.status !== 'draft') {
      return { skipped: { platform, reason: `Variant ${current.id} is ${current.status}` } };
    }

    const draft = await write(ownerId, post, platform, current?.body);
    // A template must not replace AI text just because the AI was unavailable this time.
    if (draft.fallback && current?.origin === 'ai') {
      return { skipped: { platform, reason: `Kept the current AI draft (${draft.fallback})` } };
    }
    const fallback = draft.fallback ? { platform, reason: draft.fallback } : undefined;

    if (!draft.validation.passed) {
      await deps.variants.logBlocked(draft.run, draft.validation.violations);
      return { blocked: { platform, violations: draft.validation.violations }, fallback };
    }

    if (current) {
      await deps.variants.review(ownerId, current.id, {
        status: 'rejected',
        reviewer: ownerId,
        reason: 'Replaced by regeneration',
      });
    }

    try {
      const variant = await deps.variants.storeGenerated(
        {
          postId: post.id,
          ownerId,
          platform,
          body: draft.body,
          hashtags: extractHashtags(draft.body),
          origin: draft.origin,
          validationReport: draft.validation,
        },
        draft.run,
      );
      return { variant, fallback };
    } catch (error) {
      if (!(error instanceof LiveVariantExistsError)) throw error;
      return { skipped: { platform, reason: 'Live variant already exists' } };
    }
  }

  return {
    /**
     * Generates one variant per platform from the stored post only. Without `regenerate`,
     * a platform that already has a live variant is refused. With it, a live draft is
     * rejected once its replacement passes validation; approved and published variants are kept.
     */
    async generate(
      ownerId: string,
      postId: string,
      options: { platforms?: string[]; regenerate?: boolean } = {},
    ): Promise<GenerationResult> {
      const post = await loadPost(ownerId, postId);
      const targets = options.platforms
        ? [...new Set(options.platforms)].map(checkPlatform)
        : deps.enabledPlatforms;
      const existing = await deps.variants.listByPost(ownerId, postId);
      const live = existing.filter(
        (v) => v.status !== 'rejected' && targets.includes(v.platform as Platform),
      );

      if (live.length > 0 && !options.regenerate) {
        throw new HttpError(
          409,
          'LIVE_VARIANTS_EXIST',
          `Live variants already exist for: ${live.map((v) => v.platform).join(', ')}. Use ?regenerate=true to replace drafts`,
          live.map((v) => ({ platform: v.platform, variantId: v.id, status: v.status })),
        );
      }

      const result: GenerationResult = { variants: [], blocked: [], skipped: [] };
      // In parallel, because an AI call takes seconds. Each platform is independent.
      const outcomes = await Promise.all(
        targets.map((platform) =>
          generateOne(
            ownerId,
            post,
            platform,
            live.find((v) => v.platform === platform),
          ),
        ),
      );
      for (const outcome of outcomes) {
        if (outcome.variant) result.variants.push(outcome.variant);
        if (outcome.blocked) result.blocked.push(outcome.blocked);
        if (outcome.skipped) result.skipped.push(outcome.skipped);
        if (outcome.fallback) (result.fallbacks ??= []).push(outcome.fallback);
      }
      return result;
    },

    async createManual(
      ownerId: string,
      postId: string,
      input: { platform: string; body: string },
    ): Promise<VariantRecord> {
      const post = await loadPost(ownerId, postId);
      const platform = checkPlatform(input.platform);
      const validation = validateVariant(input.body, PROFILES[platform], {
        sourceUrl: post.sourceUrl,
      });

      if (!validation.passed) {
        throw constraintViolation(platform, validation.violations);
      }

      try {
        return await deps.variants.storeManual({
          postId,
          ownerId,
          platform,
          body: input.body,
          hashtags: extractHashtags(input.body),
          origin: 'manual',
          validationReport: validation,
        });
      } catch (error) {
        if (error instanceof LiveVariantExistsError) {
          throw new HttpError(409, 'LIVE_VARIANT_EXISTS', error.message);
        }
        throw error;
      }
    },

    async listVariants(ownerId: string, postId: string): Promise<VariantRecord[]> {
      await loadPost(ownerId, postId);
      return deps.variants.listByPost(ownerId, postId);
    },

    async listRuns(ownerId: string, postId: string) {
      await loadPost(ownerId, postId);
      return deps.variants.listRuns(ownerId, postId);
    },
  };
}

export type GenerationService = ReturnType<typeof createGenerationService>;
