import { Router } from 'express';
import { z } from 'zod';
import { HttpError } from '../lib/http-error.js';
import type { HistoryService } from '../services/history-service.js';

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const STYLES = {
  mock_x: { label: 'X (mock)', accent: '#0f1419', font: 'system-ui, sans-serif', radius: '16px' },
  mock_linkedin: {
    label: 'LinkedIn (mock)',
    accent: '#0a66c2',
    font: 'system-ui, sans-serif',
    radius: '8px',
  },
} as const;

function renderCard(adapterKey: keyof typeof STYLES, body: string, createdAt: Date): string {
  const style = STYLES[adapterKey];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${style.label} preview</title>
<style>
  body { margin: 0; padding: 40px 16px; background: #f3f4f6; font-family: ${style.font}; }
  .card { max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #e5e7eb;
          border-radius: ${style.radius}; padding: 20px 24px; }
  .head { display: flex; align-items: center; gap: 12px; margin-bottom: 12px; }
  .avatar { width: 44px; height: 44px; border-radius: 50%; background: ${style.accent}; }
  .name { font-weight: 700; color: #111827; }
  .meta { font-size: 13px; color: #6b7280; }
  .text { white-space: pre-wrap; word-wrap: break-word; color: #111827; line-height: 1.5; }
  .note { max-width: 560px; margin: 12px auto 0; font-size: 12px; color: #6b7280; text-align: center; }
</style>
</head>
<body>
  <div class="card">
    <div class="head">
      <div class="avatar"></div>
      <div><div class="name">Social Media Studio</div><div class="meta">${style.label}</div></div>
    </div>
    <div class="text">${escapeHtml(body)}</div>
    <p class="meta">${escapeHtml(createdAt.toISOString())}</p>
  </div>
  <p class="note">Recorded by the mock adapter. Nothing was posted to a real platform.</p>
</body>
</html>`;
}

// Public on purpose (spec 18): ids are random UUIDs and the content is mock output only.
export function createPreviewRouter(deps: { history: HistoryService }): Router {
  const router = Router();

  router.get('/preview/:adapter/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const adapter = req.params.adapter;
    if (!id.success || (adapter !== 'mock_x' && adapter !== 'mock_linkedin')) {
      throw new HttpError(404, 'PREVIEW_NOT_FOUND', 'Preview not found');
    }
    const post = await deps.history.getMockPost(adapter, id.data);
    res.type('html').send(renderCard(adapter, post.body, post.createdAt));
  });

  return router;
}
