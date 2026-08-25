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

// Close the "Never miss a post…" landing dialog using durable anchors only.
// Strategy, in order: click the ✕ (svg[aria-label="Close"]) -> its clickable
// ancestor -> Escape -> as a last resort, strip any overlay that sits on top of
// <main>. Returns quietly whether or not a wall was present.
async function dismissLoginWall(page) {
  // 1) The ✕ button. The <svg aria-label="Close"> isn't itself clickable — its
  //    role="button" ancestor is — so click the closest button ancestor.
  const closeIcon = page.locator('svg[aria-label="Close"]').first();
  try {
    await closeIcon.waitFor({ state: 'visible', timeout: 6000 });
    const btn = page.locator('[role="button"]:has(svg[aria-label="Close"])').first();
    if (await btn.count()) {
      await btn.click({ timeout: 3000 }).catch(() => closeIcon.click({ force: true, timeout: 3000 }));
    } else {
      await closeIcon.click({ force: true, timeout: 3000 }).catch(() => {});
    }
  } catch (_) { /* no wall, or it didn't appear in time — carry on */ }

  // 2) Escape as a cheap secondary.
  await page.keyboard.press('Escape').catch(() => {});

  // 3) Wait for the dialog to actually detach; then release any scroll-lock.
  await page.waitForFunction(() => {
    // dialog is gone when the "Sign up for Instagram to stay in the loop." text is absent
    return !Array.from(document.querySelectorAll('span'))
      .some(s => /stay in the loop/i.test(s.textContent || ''));
  }, { timeout: 4000 }).catch(() => {});

  // 4) Last-resort scrub: remove fixed/absolute full-screen overlays covering <main>.
  await page.evaluate(() => {
    const kill = [];
    document.querySelectorAll('body *').forEach(el => {
      const cs = getComputedStyle(el);
      if ((cs.position === 'fixed' || cs.position === 'absolute') &&
          el.getBoundingClientRect().width  >= window.innerWidth  * 0.8 &&
          el.getBoundingClientRect().height >= window.innerHeight * 0.6 &&
          /stay in the loop|Sign up for Instagram/i.test(el.textContent || '')) {
        kill.push(el);
      }
    });
    kill.forEach(el => el.remove());
    document.body.style.overflow = 'auto';
  }).catch(() => {});
}

// Screenshot the currently-active carousel slide, waiting for the image to
// actually decode so we never capture a blank/greyed frame.
async function shootActiveSlide(page) {
  let buf = null;
  const target = page.locator(
    'article img[srcset], article video, main img[srcset], main video'
  ).first();
  try {
    await target.waitFor({ state: 'visible', timeout: 8000 });
    await target.scrollIntoViewIfNeeded().catch(() => {});
    await page.waitForFunction((el) => {
      if (!el) return false;
      if (el.tagName === 'VIDEO') return true;
      return el.complete && el.naturalWidth > 0;
    }, await target.elementHandle().catch(() => null), { timeout: 6000 }).catch(() => {});
    buf = await target.screenshot({ type: 'png' }).catch(() => null);
  } catch (_) { /* fall through */ }
  if (!buf) buf = await page.screenshot({ type: 'png', fullPage: false }).catch(() => null);
  return buf ? buf.toString('base64') : '';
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

    // Dismiss the wall by STABLE anchors only — aria-label / <title>, never hashed classes.
    // The landing dialog has NO role="dialog"; its only durable anchor is the ✕ close
    // button: <svg aria-label="Close"><title>Close</title>. Click that first.
    await dismissLoginWall(page);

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

    // One URL in -> one screenshot out. The sheet already tracks each carousel
    // slide as its own ?img_index=N row, so the server never loops slides itself.
    result.screenshot_base64 = await shootActiveSlide(page);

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
