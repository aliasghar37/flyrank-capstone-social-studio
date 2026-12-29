import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'dotenv';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Every file git would commit: tracked, plus new files that are not ignored. */
function committableFiles(): string[] {
  const out = execFileSync(
    'git',
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    {
      cwd: root,
      encoding: 'utf8',
    },
  );
  return out
    .split('\0')
    .filter(Boolean)
    .filter((file) => existsSync(join(root, file)))
    .filter((file) => !/\.(png|jpe?g|gif|ico|webp|woff2?)$/.test(file));
}

const PATTERNS: [string, RegExp][] = [
  ['Discord webhook', /discord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[\w-]{60,}/],
  ['Telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['Groq API key', /\bgsk_[A-Za-z0-9]{40,}\b/],
  ['Google API key', /\b(?:AIza[\w-]{35}|AQ\.[\w-]{40,})/],
  ['Clerk secret key', /\bsk_(?:test|live)_[A-Za-z0-9]{30,}\b/],
  ['Private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
];

describe('secrets stay out of the repository', () => {
  const files = committableFiles();
  const contents = files.map((file) => [file, readFileSync(join(root, file), 'utf8')] as const);

  it('ignores .env and ships .env.example', () => {
    expect(files).not.toContain('.env');
    expect(files).toContain('.env.example');
    const ignored = execFileSync('git', ['check-ignore', '.env'], { cwd: root, encoding: 'utf8' });
    expect(ignored.trim()).toBe('.env');
  });

  it('no committable file matches a token pattern', () => {
    const hits = contents.flatMap(([file, text]) =>
      PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([name]) => `${file}: ${name}`),
    );
    expect(hits).toEqual([]);
  });

  it('no committable file contains a secret value from the local .env', () => {
    const envPath = join(root, '.env');
    if (!existsSync(envPath)) return;
    const env = parse(readFileSync(envPath));
    const secrets = [
      'TELEGRAM_BOT_TOKEN',
      'DISCORD_WEBHOOK_URL',
      'GEMINI_API_KEY',
      'CLERK_SECRET_KEY',
    ]
      .map((key) => env[key])
      .filter((value): value is string => !!value && !/replace|your_channel/.test(value));

    const hits = contents.flatMap(([file, text]) =>
      secrets.some((secret) => text.includes(secret)) ? [file] : [],
    );
    expect(hits).toEqual([]);
  });
});
