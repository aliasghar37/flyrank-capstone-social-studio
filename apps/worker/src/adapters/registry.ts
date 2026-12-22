import type { Pool } from 'pg';
import type { AdapterKey, SocialPublisher } from '@studio/shared';
import { isAdapterKey, missingAdapterVars } from '@studio/shared';
import { DiscordPublisher } from './discord.js';
import { MockPublisher } from './mock.js';
import { TelegramPublisher } from './telegram.js';

export class AdapterNotConfiguredError extends Error {
  constructor(
    readonly adapterKey: string,
    readonly missing: string[],
  ) {
    super(
      missing.length
        ? `Adapter '${adapterKey}' is not configured; missing ${missing.join(', ')}`
        : `Unknown adapter '${adapterKey}'`,
    );
    this.name = 'AdapterNotConfiguredError';
  }
}

export interface RegistryDeps {
  db: Pool;
  env: Record<string, string | undefined>;
  publicApiUrl: string;
  fetchImpl?: typeof fetch;
}

/**
 * The only place that knows which class serves which adapter key. Callers get a
 * SocialPublisher and never branch on the platform. There is no fallback to a mock:
 * history must show where a post really went.
 */
export function createPublisherRegistry(deps: RegistryDeps) {
  const factories: Record<AdapterKey, () => SocialPublisher> = {
    telegram: () =>
      new TelegramPublisher(
        deps.env.TELEGRAM_BOT_TOKEN!,
        deps.env.TELEGRAM_CHAT_ID!,
        deps.fetchImpl,
      ),
    discord: () => new DiscordPublisher(deps.env.DISCORD_WEBHOOK_URL!, deps.fetchImpl),
    mock_telegram: () => new MockPublisher('mock_telegram', deps.db, deps.publicApiUrl),
    mock_x: () => new MockPublisher('mock_x', deps.db, deps.publicApiUrl),
    mock_linkedin: () => new MockPublisher('mock_linkedin', deps.db, deps.publicApiUrl),
  };
  const cache = new Map<AdapterKey, SocialPublisher>();

  return function resolvePublisher(key: string): SocialPublisher {
    if (!isAdapterKey(key)) throw new AdapterNotConfiguredError(key, []);
    const cached = cache.get(key);
    if (cached) return cached;

    const missing = missingAdapterVars(key, deps.env);
    if (missing.length) throw new AdapterNotConfiguredError(key, missing);

    const publisher = factories[key]();
    cache.set(key, publisher);
    return publisher;
  };
}

export type ResolvePublisher = ReturnType<typeof createPublisherRegistry>;
