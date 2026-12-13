import type { PublishRequest, PublishResult, SocialPublisher } from '@studio/shared';
import { PublishError } from '@studio/shared';
import { errorForStatus, postJson, REQUEST_TIMEOUT_MS, secondsToMs } from './http.js';

const MAX_CONTENT_LENGTH = 2000;

interface DiscordMessage {
  id: string;
  channel_id: string;
}

/**
 * Posts through a channel webhook. Discord has no idempotency key, so duplicates are
 * prevented by the slot claim and the attempt journal, not by this class.
 */
export class DiscordPublisher implements SocialPublisher {
  readonly key = 'discord';
  readonly supportsIdempotentLookup = false;
  private guildId: string | null = null;

  constructor(
    private readonly webhookUrl: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (req.text.length > MAX_CONTENT_LENGTH) {
      throw new PublishError(
        `Discord messages are limited to ${MAX_CONTENT_LENGTH} characters`,
        'permanent',
      );
    }

    const url = new URL(this.webhookUrl);
    url.searchParams.set('wait', 'true');
    const response = await postJson(
      url.toString(),
      // No @everyone or role pings from post text.
      { content: req.text, allowed_mentions: { parse: [] } },
      this.fetchImpl,
    );

    if (response.status < 200 || response.status >= 300) {
      const body = response.body as { message?: string; retry_after?: number } | null;
      const retryAfterMs =
        secondsToMs(body?.retry_after) ?? secondsToMs(response.headers.get('retry-after'));
      throw errorForStatus(
        response.status,
        `Discord returned ${response.status}${body?.message ? `: ${body.message}` : ''}`,
        retryAfterMs,
      );
    }

    const message = response.body as DiscordMessage | null;
    if (!message?.id) {
      // Accepted, but we cannot tell which message it is.
      throw new PublishError(
        'Discord accepted the request but returned no message id',
        'ambiguous',
      );
    }

    const guildId = await this.lookupGuildId();
    return {
      externalId: message.id,
      externalUrl: `https://discord.com/channels/${guildId}/${message.channel_id}/${message.id}`,
      raw: { channelId: message.channel_id },
    };
  }

  // GET on the webhook returns its guild id. Cached after the first success.
  private async lookupGuildId(): Promise<string> {
    if (this.guildId) return this.guildId;
    try {
      const response = await this.fetchImpl(this.webhookUrl, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const body = (await response.json()) as { guild_id?: string };
      if (body.guild_id) this.guildId = body.guild_id;
    } catch {
      // The post already went out; a missing guild id must not turn it into a failure.
    }
    return this.guildId ?? '@me';
  }
}
