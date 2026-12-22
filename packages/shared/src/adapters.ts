// Adapter keys and the environment each real adapter needs.
// Used by the API (refuse to schedule to an unconfigured adapter) and the worker (registry).

export const ADAPTER_KEYS = [
  'telegram',
  'discord',
  'mock_telegram',
  'mock_x',
  'mock_linkedin',
] as const;
export type AdapterKey = (typeof ADAPTER_KEYS)[number];

export const MOCK_ADAPTER_KEYS = ['mock_telegram', 'mock_x', 'mock_linkedin'] as const;
export type MockAdapterKey = (typeof MOCK_ADAPTER_KEYS)[number];

export function isMockAdapterKey(value: string): value is MockAdapterKey {
  return (MOCK_ADAPTER_KEYS as readonly string[]).includes(value);
}

export function isAdapterKey(value: string): value is AdapterKey {
  return (ADAPTER_KEYS as readonly string[]).includes(value);
}

const REQUIRED_VARS: Record<AdapterKey, readonly string[]> = {
  telegram: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID'],
  discord: ['DISCORD_WEBHOOK_URL'],
  mock_telegram: [],
  mock_x: [],
  mock_linkedin: [],
};

// Values copied unchanged from .env.example count as missing.
function isPlaceholder(value: string): boolean {
  return /replace_me|replace\/me|your_channel/.test(value);
}

/** Names of the variables an adapter still needs. Empty means it is ready to use. */
export function missingAdapterVars(
  key: AdapterKey,
  env: Record<string, string | undefined>,
): string[] {
  return REQUIRED_VARS[key].filter((name) => {
    const value = env[name]?.trim();
    return !value || isPlaceholder(value);
  });
}
