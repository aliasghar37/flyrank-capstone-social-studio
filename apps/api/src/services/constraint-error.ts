import type { Violation } from '@studio/shared';
import { HttpError } from '../lib/http-error.js';

export function constraintViolation(platform: string, violations: Violation[]): HttpError {
  return new HttpError(
    422,
    'CONSTRAINT_VIOLATION',
    `Variant violates ${violations.length} rule(s) for platform '${platform}': ${violations
      .map((v) => v.rule)
      .join(', ')}`,
    violations,
  );
}
