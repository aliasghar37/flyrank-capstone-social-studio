import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

// Spec 14.3: only adapters/ may import a platform adapter. Everything else goes
// through the registry and the SocialPublisher interface.
const root = join(import.meta.dirname, '..');
const PLATFORM_MODULE = /from '[^']*adapters\/(discord|telegram|mock|http)\.js'/;

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory())
      return entry.name === 'node_modules' || entry.name === 'dist' ? [] : sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('adapter boundary', () => {
  it('nothing outside adapters/ imports a platform adapter', () => {
    const offenders = ['apps/api/src', 'apps/worker/src', 'packages/shared/src']
      .flatMap((dir) => sourceFiles(join(root, dir)))
      .filter((file) => !file.includes('/adapters/'))
      .filter((file) => PLATFORM_MODULE.test(readFileSync(file, 'utf8')))
      .map((file) => relative(root, file));
    expect(offenders).toEqual([]);
  });
});
