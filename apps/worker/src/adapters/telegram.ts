import type { PublishRequest, PublishResult, SocialPublisher } from '@studio/shared';
import { PublishError } from '@studio/shared';
import { errorForStatus, postJson, secondsToMs } from './http.js';

const MAX_TEXT_LENGTH = 4096;

interface TelegramResponse {
  ok: boolean;
  description?: string;
  result?: { message_id: number };
  parameters?: { retry_after?: number };
}

/** Posts to a channel with the Bot API sendMessage method. No native idempotency key. */
export class TelegramPublisher implements SocialPublisher {
  readonly key = 'telegram';
  readonly supportsIdempotentLookup = false;

  constructor(
    private readonly botToken: string,
    private readonly chatId: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async publish(req: PublishRequest): Promise<PublishResult> {
    if (req.text.length > MAX_TEXT_LENGTH) {
      throw new PublishError(
        `Telegram messages are limited to ${MAX_TEXT_LENGTH} characters`,
        'permanent',
      );
    }

    const response = await postJson(
      `https://api.telegram.org/bot${this.botToken}/sendMessage`,
      { chat_id: this.chatId, text: req.text },
      this.fetchImpl,
    );
    const body = response.body as TelegramResponse | null;

    if (response.status < 200 || response.status >= 300 || !body?.ok) {
      throw errorForStatus(
        response.status,
        `Telegram returned ${response.status}${body?.description ? `: ${body.description}` : ''}`,
        secondsToMs(body?.parameters?.retry_after),
      );
    }

    const messageId = body.result?.message_id;
    if (messageId === undefined) {
      throw new PublishError(
        'Telegram accepted the request but returned no message id',
        'ambiguous',
      );
    }

    return { externalId: String(messageId), externalUrl: this.messageLink(messageId) };
  }

  // Public channels: t.me/<username>/<id>. Private channels: t.me/c/<id without -100>/<id>.
  private messageLink(messageId: number): string {
    if (this.chatId.startsWith('@')) {
      return `https://t.me/${this.chatId.slice(1)}/${messageId}`;
    }
    return `https://t.me/c/${this.chatId.replace(/^-100/, '')}/${messageId}`;
  }
}
