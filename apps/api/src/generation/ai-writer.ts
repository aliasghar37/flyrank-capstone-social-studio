import { validateVariant } from '@studio/shared';
import type { ConstraintProfile, ValidationResult } from '@studio/shared';
import type { AiClient } from './gemini.js';
import { checkNumbers } from './grounding.js';
import { buildPrompt } from './prompt.js';
import type { SourcePost } from './template.js';

const MAX_ATTEMPTS = 2;

export interface AiDraft {
  body: string;
  validation: ValidationResult;
  attempts: number;
  promptTokens: number;
  completionTokens: number;
}

export async function writeWithAi(
  client: AiClient,
  post: SourcePost,
  profile: ConstraintProfile,
  previous?: string,
): Promise<AiDraft> {
  let promptTokens = 0;
  let completionTokens = 0;
  let rejected: Parameters<typeof buildPrompt>[0]['rejected'];

  for (let attempts = 1; ; attempts++) {
    const answer = await client.complete(buildPrompt({ post, profile, previous, rejected }));
    promptTokens += answer.promptTokens;
    completionTokens += answer.completionTokens;

    const violations = [
      ...validateVariant(answer.text, profile, { sourceUrl: post.sourceUrl }).violations,
      ...checkNumbers(answer.text, post),
    ];
    if (violations.length === 0 || attempts === MAX_ATTEMPTS) {
      return {
        body: answer.text,
        validation: { passed: violations.length === 0, violations },
        attempts,
        promptTokens,
        completionTokens,
      };
    }
    rejected = { text: answer.text, violations };
  }
}
