import pino from 'pino';

export const logger = pino({
  level: process.env.LOG_LEVEL ?? 'info',
  redact: {
    paths: [
      'req.headers.authorization',
      '*.token',
      '*.authorization',
      'TELEGRAM_BOT_TOKEN',
      'DISCORD_WEBHOOK_URL',
      'GEMINI_API_KEY',
    ],
    censor: '[redacted]',
  },
});
