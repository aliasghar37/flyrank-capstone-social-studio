import { join } from 'node:path';
import { config } from 'dotenv';
import { ADAPTER_KEYS } from '@studio/shared';
import { z } from 'zod';
import { repoRoot } from '../lib/repo-root.js';

config({ path: join(repoRoot, '.env') });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  PLATFORMS_CONFIG_PATH: z.string().default('./config/platforms.json'),
  PUBLIC_API_URL: z.string().url().default('http://localhost:4000'),
  FORCE_ADAPTER: z.union([z.literal(''), z.enum(ADAPTER_KEYS)]).default(''),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_CHAT_ID: z.string().optional(),
  DISCORD_WEBHOOK_URL: z.string().optional(),
  PUBLISH_LEASE_SECONDS: z.coerce.number().int().positive().default(60),
  MAX_PUBLISH_ATTEMPTS: z.coerce.number().int().positive().default(5),
  RECONCILE_INTERVAL_SECONDS: z.coerce.number().int().positive().default(30),
  ENABLE_CRASH_HOOKS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  CRASH_AT: z.enum(['', 'after_claim', 'after_mark', 'after_send']).default(''),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid worker environment configuration:', parsed.error.issues);
  process.exit(1);
}

export const env = parsed.data;
