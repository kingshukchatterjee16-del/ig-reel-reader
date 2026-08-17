# IG Reel Reader (Playwright service)

Small HTTP service that opens a public Instagram post/reel, dismisses the login wall
using **stable anchors** (`[role="dialog"]`, `Escape`, `aria-label`) — never the
rotating hashed classes — and returns the caption, hashtags, thumbnail URL, and a
screenshot of the media for a vision model to describe.

## Why it's built this way
- **Embed-first:** tries `/embed/captioned/` before the full page — that endpoint
  usually renders the caption with no modal at all.
- **Stable selectors only:** targets ARIA roles/labels and JSON-LD, so Meta's weekly
  class-name churn (`x1i10hfl…`) doesn't break it.
- **JSON before pixels:** reads `script[type="application/ld+json"]` and `og:` meta for
  text; screenshots only for the visual the vision model needs.

## Run it

### Docker (recommended — browsers preinstalled)
```
docker build -t ig-reel-reader .
docker run -p 3000:3000 -e AUTH_TOKEN=your-secret ig-reel-reader
```

### Node (local)
```
npm install
npx playwright install chromium --with-deps
AUTH_TOKEN=your-secret npm start
```

## Call it
```
POST http://YOUR_HOST:3000/read-reel
Headers: Content-Type: application/json  |  x-auth-token: your-secret
Body: { "url": "https://www.instagram.com/python_guruji_/reel/Dbp8yyZMWE3/" }
```

Response:
```json
{
  "url": "...",
  "caption": "Welcome to Guido's Coding Class! ...",
  "hashtags": ["#python", "#coding"],
  "thumbnail_url": "https://scontent.cdninstagram.com/...jpg",
  "author": "python_guruji_",
  "screenshot_base64": "iVBORw0KGgo...",
  "source": "embed"
}
```

## From n8n (HTTP Request node)
- Method: POST
- URL: `http://YOUR_HOST:3000/read-reel`
- Auth: none (or add header `x-auth-token`)
- Send Headers: `Content-Type: application/json`
- Send Body (JSON): `={{ JSON.stringify({ url: $json.reference_url }) }}`

Then feed `screenshot_base64` to Gemini (generateContent, IMAGE input) to produce
`image_prompt_optimized`, and store `caption` / `hashtags` in your sheet columns.

## Notes
- Reading other users' posts via automation is against Instagram's ToS; you accepted
  that tradeoff. Keep volume low and add delays to reduce breakage/blocks.
- If a specific reel returns an empty caption, it's usually because the `/embed/`
  variant was unavailable — the full-page JSON-LD fallback still returns the screenshot.
- Selectors may still need occasional maintenance; they're chosen to minimize it, not
  eliminate it.
