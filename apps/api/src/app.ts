import cors from 'cors';
import express from 'express';
import type { Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import { env } from './config/env.js';
import { pool } from './db/pool.js';
import { wakeSlot } from './db/publish-queue.js';
import { createAiClient } from './generation/gemini.js';
import { logger } from './lib/logger.js';
import { requireOwner } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { createHistoryRepository } from './repositories/history.js';
import { createPostsRepository } from './repositories/posts.js';
import { createSlotsRepository } from './repositories/slots.js';
import { createVariantsRepository } from './repositories/variants.js';
import { healthRouter } from './routes/health.js';
import { createHistoryRouter } from './routes/history.js';
import { platformsRouter } from './routes/platforms.js';
import { createPostsRouter } from './routes/posts.js';
import { createPreviewRouter } from './routes/preview.js';
import { createReviewRouter } from './routes/review.js';
import { createSlotsRouter } from './routes/slots.js';
import { createVariantsRouter } from './routes/variants.js';
import { createGenerationService } from './services/generation-service.js';
import { createHistoryService } from './services/history-service.js';
import { createIngestService } from './services/ingest-service.js';
import { loadPlatformConfig } from './services/platform-config.js';
import { createReviewService } from './services/review-service.js';
import { createSlotsService } from './services/slots-service.js';

export const app: Express = express();

app.disable('x-powered-by');
app.use(helmet());
app.use(cors({ origin: env.WEB_URL }));
app.use(express.json({ limit: '1mb' }));
app.use(pinoHttp({ logger }));

app.use(healthRouter);
app.use('/api', platformsRouter);

const posts = createPostsRepository(pool);
app.use('/api', requireOwner, createPostsRouter({ ingest: createIngestService(posts) }));

const variants = createVariantsRepository(pool);
const platformConfig = loadPlatformConfig();
const ai = createAiClient({ apiKey: env.GEMINI_API_KEY, model: env.LLM_MODEL });
logger.info(ai ? `Generation: ${ai.model}, templates as fallback` : 'Generation: templates');
const generation = createGenerationService({
  posts,
  variants,
  enabledPlatforms: platformConfig.enabled,
  ai,
});
const slots = createSlotsRepository(pool);
const history = createHistoryService({ history: createHistoryRepository(pool), slots });
const review = createReviewService({
  posts,
  variants,
  slots,
  adapters: platformConfig.adapters,
  adapterEnv: {
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
    TELEGRAM_CHAT_ID: env.TELEGRAM_CHAT_ID,
    DISCORD_WEBHOOK_URL: env.DISCORD_WEBHOOK_URL,
  },
  forceAdapter: env.FORCE_ADAPTER,
  wake: wakeSlot,
});
app.use('/api', requireOwner, createVariantsRouter({ generation }));
app.use('/api', requireOwner, createReviewRouter({ review }));
app.use('/api', requireOwner, createHistoryRouter({ history }));
app.use(
  '/api',
  requireOwner,
  createSlotsRouter({ slots: createSlotsService({ slots, wake: wakeSlot }) }),
);
app.use(createPreviewRouter({ history }));

app.use(notFoundHandler);
app.use(errorHandler);
