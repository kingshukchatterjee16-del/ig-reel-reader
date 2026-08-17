// IG Reel Reader — a small HTTP service that opens a public Instagram post/reel,
// dismisses the login wall by STABLE anchors (never the hashed x1i10hfl-style classes),
// extracts caption/hashtags/thumbnail from embedded JSON, and screenshots the media.
// n8n calls POST /read-reel { url } and gets back JSON.

const express = require('express');
const { chromium } = require('playwright');

const app = express();
app.use(express.json({ limit: '2mb' }));

const PORT = process.env.PORT || 3000;
const AUTH_TOKEN = process.env.AUTH_TOKEN || ''; // optional shared secret for x-auth-token header

let browser;
async function getBrowser() {
  if (!browser || !browser.isConnected()) {
    browser = await chromium.launch({
      headless: true,
      args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-blink-features=AutomationControlled'],
    });
  }
  return browser;
}

function extractHashtags(text) {
  if (!text) return [];
  const m = text.match(/#[\w\u00C0-\uFFFF]+/g) || [];
  return [...new Set(m)];
}

async function readReel(url) {
  const b = await getBrowser();
  const context = await b.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US',
  });
  const page = await context.newPage();
  const result = { url, caption: '', hashtags: [], thumbnail_url: '', author: '', screenshot_base64: '', source: '' };

  try {
    // --- 1) Try the /embed/captioned/ endpoint first: most stable, usually NO login wall ---
    const embedUrl = url.replace(/\/?$/, '/') + 'embed/captioned/';
    try {
      await page.goto(embedUrl, { waitUntil: 'networkidle', timeout: 30000 });
      const cap = await page.$eval('.Caption', el => el.innerText).catch(() => null);
      if (cap) { result.caption = cap.trim(); result.source = 'embed'; }
    } catch (_) { /* fall through to full page */ }

    // --- 2) Full page: JSON-LD, og: meta, and the screenshot ---
    await page.goto(url, { waitUntil: 'networkidle', timeout: 45000 });

    // Dismiss the wall by STABLE anchors only — role/aria, never hashed classes.
    await page.keyboard.press('Escape').catch(() => {});
    await page.evaluate(() => {
      document.querySelectorAll('[role="dialog"]').forEach(d => d.remove());
      document.body.style.overflow = 'auto';          // release scroll-lock
    }).catch(() => {});

    // JSON-LD blocks (most durable source of caption/thumbnail/author)
    const ldBlocks = await page.$$eval('script[type="application/ld+json"]',
      nodes => nodes.map(n => n.textContent).filter(Boolean)).catch(() => []);
    for (const raw of ldBlocks) {
      try {
        const parsed = JSON.parse(raw);
        const obj = Array.isArray(parsed) ? parsed[0] : parsed;
        if (!obj) continue;
        if (!result.caption) result.caption = (obj.caption || obj.articleBody || obj.description || '').trim();
        if (!result.thumbnail_url && obj.thumbnailUrl)
          result.thumbnail_url = Array.isArray(obj.thumbnailUrl) ? obj.thumbnailUrl[0] : obj.thumbnailUrl;
        if (!result.author && obj.author)
          result.author = obj.author.alternateName || obj.author.name || '';
      } catch (_) {}
    }
    if (!result.source) result.source = 'page';

    // Fallbacks via Open Graph meta tags
    if (!result.thumbnail_url)
      result.thumbnail_url = await page.$eval('meta[property="og:image"]', el => el.content).catch(() => '');
    if (!result.caption)
      result.caption = (await page.$eval('meta[property="og:title"]', el => el.content).catch(() => '')) || '';

    result.hashtags = extractHashtags(result.caption);

    // Screenshot the media element (crop tight); fall back to viewport shot.
    let buf = null;
    const target = await page.$('article video, article img[srcset], main video, main img[srcset]');
    if (target) buf = await target.screenshot({ type: 'png' }).catch(() => null);
    if (!buf) buf = await page.screenshot({ type: 'png', fullPage: false });
    result.screenshot_base64 = buf ? buf.toString('base64') : '';

    return result;
  } finally {
    await context.close().catch(() => {});
  }
}

app.post('/read-reel', async (req, res) => {
  if (AUTH_TOKEN && req.headers['x-auth-token'] !== AUTH_TOKEN)
    return res.status(401).json({ error: 'unauthorized' });
  const { url } = req.body || {};
  if (!url || !/instagram\.com\//.test(url))
    return res.status(400).json({ error: 'provide a valid instagram url in {url}' });
  try {
    res.json(await readReel(url));
  } catch (e) {
    res.status(500).json({ error: String((e && e.message) || e) });
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));

app.listen(PORT, () => console.log(`ig-reel-reader listening on :${PORT}`));
process.on('SIGTERM', async () => { if (browser) await browser.close().catch(() => {}); process.exit(0); });
