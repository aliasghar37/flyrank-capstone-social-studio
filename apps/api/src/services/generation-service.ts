import { extractHashtags, PROFILES, validateVariant } from '@studio/shared';
import type { Platform, Violation } from '@studio/shared';
import { generateTemplate } from '../generation/template.js';
import { HttpError } from '../lib/http-error.js';
import { constraintViolation } from './constraint-error.js';
import type { PostRecord, PostsRepository } from '../repositories/posts.js';
import type { VariantRecord, VariantsRepository } from '../repositories/variants.js';
import { LiveVariantExistsError } from '../repositories/variants.js';

export interface GenerationResult {
  variants: VariantRecord[];
  blocked: { platform: Platform; violations: Violation[] }[];
  skipped: { platform: Platform; reason: string }[];
}

export function createGenerationService(deps: {
  posts: PostsRepository;
  variants: VariantsRepository;
  enabledPlatforms: readonly Platform[];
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
      for (const platform of targets) {
        const current = live.find((v) => v.platform === platform);
        if (current && current.status !== 'draft') {
          result.skipped.push({ platform, reason: `Variant ${current.id} is ${current.status}` });
          continue;
        }

        const started = Date.now();
        const profile = PROFILES[platform];
        const body = generateTemplate(post, profile);
        const validation = validateVariant(body, profile, { sourceUrl: post.sourceUrl });
        const run = {
          postId,
          ownerId,
          platform,
          engine: 'template',
          latencyMs: Date.now() - started,
        };

        if (!validation.passed) {
          await deps.variants.logBlocked(run, validation.violations);
          result.blocked.push({ platform, violations: validation.violations });
          continue;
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
              postId,
              ownerId,
              platform,
              body,
              hashtags: extractHashtags(body),
              origin: 'template',
              validationReport: validation,
            },
            run,
          );
          result.variants.push(variant);
        } catch (error) {
          if (!(error instanceof LiveVariantExistsError)) throw error;
          result.skipped.push({ platform, reason: 'Live variant already exists' });
        }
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
