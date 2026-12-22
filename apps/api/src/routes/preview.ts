import { Router } from 'express';
import { isMockAdapterKey, type MockAdapterKey } from '@studio/shared';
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

/** Links and hashtags styled the way each platform shows them. */
function richText(body: string, linkColor: string): string {
  return escapeHtml(body)
    .replace(
      /https?:\/\/[^\s<]+/g,
      (url) => `<a href="${url}" style="color:${linkColor}">${url}</a>`,
    )
    .replace(/(^|\s)(#[\p{L}\p{N}_]+)/gu, `$1<span style="color:${linkColor}">$2</span>`);
}

function timeLabel(date: Date): string {
  return date.toLocaleString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

interface Look {
  label: string;
  page: string;
  card: (body: string, at: Date) => string;
}

const LOOKS: Record<MockAdapterKey, Look> = {
  mock_x: {
    label: 'X',
    page: '#000',
    card: (body, at) => `
      <div style="background:#000;color:#e7e9ea;border:1px solid #2f3336;border-radius:16px;padding:16px 20px">
        <div style="display:flex;gap:12px;align-items:center">
          <div style="width:44px;height:44px;border-radius:50%;background:#1d9bf0;display:grid;place-items:center;font-weight:700">S</div>
          <div><b>Social Media Studio</b> <span style="color:#1d9bf0">✓</span><br><span style="color:#71767b">@socialstudio</span></div>
        </div>
        <p style="font-size:17px;line-height:1.45;white-space:pre-wrap;margin:14px 0">${richText(body, '#1d9bf0')}</p>
        <p style="color:#71767b;font-size:14px;margin:0;padding-bottom:12px;border-bottom:1px solid #2f3336">${timeLabel(at)} · <b style="color:#e7e9ea">1</b> View</p>
        <div style="display:flex;justify-content:space-around;color:#71767b;padding-top:12px">💬 0 &nbsp; 🔁 0 &nbsp; ♡ 0 &nbsp; 🔖</div>
      </div>`,
  },
  mock_linkedin: {
    label: 'LinkedIn',
    page: '#f4f2ee',
    card: (body, at) => `
      <div style="background:#fff;color:#191919;border:1px solid #e0dfdc;border-radius:8px;padding:16px 20px">
        <div style="display:flex;gap:12px;align-items:center">
          <div style="width:48px;height:48px;border-radius:4px;background:#0a66c2;color:#fff;display:grid;place-items:center;font-weight:700">S</div>
          <div><b>Social Media Studio</b><br><span style="color:#666;font-size:13px">Company · ${timeLabel(at)} · 🌐</span></div>
        </div>
        <p style="font-size:14px;line-height:1.5;white-space:pre-wrap;margin:14px 0">${richText(body, '#0a66c2')}</p>
        <div style="display:flex;justify-content:space-around;color:#666;font-weight:600;font-size:14px;border-top:1px solid #e0dfdc;padding-top:10px">
          <span>👍 Like</span><span>💬 Comment</span><span>🔁 Repost</span><span>➤ Send</span>
        </div>
      </div>`,
  },
  mock_telegram: {
    label: 'Telegram',
    page: '#8bb380',
    card: (body, at) => `
      <div style="background:#527da3;color:#fff;border-radius:12px 12px 0 0;padding:10px 16px;display:flex;gap:12px;align-items:center">
        <div style="width:40px;height:40px;border-radius:50%;background:#2aabee;display:grid;place-items:center;font-weight:700">S</div>
        <div><b>Social Media Studio</b><br><span style="font-size:13px;opacity:.8">channel · 1 subscriber</span></div>
      </div>
      <div style="background:#c8dbb5;padding:20px 16px;border-radius:0 0 12px 12px">
        <div style="background:#fff;color:#000;border-radius:12px;padding:10px 14px;max-width:90%">
          <b style="color:#2aabee;font-size:14px">Social Media Studio</b>
          <p style="font-size:15px;line-height:1.4;white-space:pre-wrap;margin:6px 0">${richText(body, '#168acd')}</p>
          <div style="text-align:right;color:#8a8a8a;font-size:12px">👁 1 · ${at.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}</div>
        </div>
      </div>`,
  },
};

function renderPage(adapterKey: MockAdapterKey, body: string, createdAt: Date): string {
  const look = LOOKS[adapterKey];
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Posted to ${look.label} (mock)</title>
</head>
<body style="margin:0;padding:32px 16px;background:${look.page};font-family:system-ui,-apple-system,sans-serif">
  <div style="max-width:560px;margin:0 auto">
    <div style="background:#ecfdf5;color:#065f46;border:1px solid #a7f3d0;border-radius:10px;padding:10px 14px;margin-bottom:16px;font-size:14px">
      ✓ <b>Posted to ${look.label}</b> · ${escapeHtml(createdAt.toISOString())}
    </div>
    ${look.card(body, createdAt)}
    <p style="font-size:12px;color:#555;text-align:center;margin-top:14px">
      Mock adapter: recorded by Social Media Studio, not sent to ${look.label}.
    </p>
  </div>
</body>
</html>`;
}

// Public on purpose (spec 18): ids are random UUIDs and the content is mock output only.
export function createPreviewRouter(deps: { history: HistoryService }): Router {
  const router = Router();

  router.get('/preview/:adapter/:id', async (req, res) => {
    const id = z.uuid().safeParse(req.params.id);
    const adapter = req.params.adapter;
    if (!id.success || !isMockAdapterKey(adapter)) {
      throw new HttpError(404, 'PREVIEW_NOT_FOUND', 'Preview not found');
    }
    const post = await deps.history.getMockPost(adapter, id.data);
    res.type('html').send(renderPage(adapter, post.body, post.createdAt));
  });

  return router;
}
