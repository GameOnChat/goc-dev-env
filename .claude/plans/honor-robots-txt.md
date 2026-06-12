# Plan: Robots.txt Politeness for Wiki Scraper

## Plan overview
`scripts/wiki-scraper-script.js` makes HTTP requests to Fandom MediaWiki APIs without first
checking each domain's `robots.txt`. It uses hardcoded delays (500ms for pagination, 1000ms
between page batches) instead of respecting the site's declared `Crawl-delay` directive.

## Goal
Before scraping any game's wiki, fetch and parse its `robots.txt`. Use the `Crawl-delay`
value (converting to milliseconds) as the inter-batch delay throughout the scrape. If no
`Crawl-delay` is declared, fall back to a configurable default (1000ms). Cache parsed
rules per domain to avoid redundant fetches.

## Acceptance criteria

- Given `fandom_url = "https://minecraft.fandom.com/api.php"`:
  - The scraper fetches `https://minecraft.fandom.com/robots.txt` once before scraping begins.
  - If `robots.txt` contains `Crawl-delay: 2`, the scraper waits ≥2000ms between page batches.
  - If `robots.txt` has no `Crawl-delay`, the scraper uses the default (1000ms).
  - The detected delay is logged at startup (visible even without `VERBOSE=true`).
- Given two games on the same domain: `robots.txt` is fetched only once (cached).
- Given `robots.txt` fetch fails (network error / 404): scraper logs a warning and continues with default delay.
- `npm test` runs all unit tests and they all pass.

**Example log output:**
```
🤖 minecraft.fandom.com — robots.txt crawl-delay: 2s → using 2000ms inter-batch delay
```

## Context
The scraper is an offline data-pipeline stage (`processSingleGame` + batch loop) that hits
Fandom's MediaWiki `api.php` endpoint. Fandom wikis are all separate subdomains, each with
their own `robots.txt`. The existing `delay()` calls are politeness hints but are not
domain-aware. This change makes the scraper a good citizen by reading each domain's stated
preferences, which reduces the risk of IP bans and aligns with scraping best practices.

Related patterns in the codebase:
- `delay(ms)` helper at `wiki-scraper-script.js:54` — reuse as-is.
- `CONCURRENT_BATCH_SIZE` env var controls how many page fetches fire per batch — the
  crawl-delay applies between batches, not per-request within a batch.

## Execution steps

> Note: `robots-parser` is a parser only — it does not fetch `robots.txt` automatically. We provide the content. No separate module needed; everything is inlined in the scraper.

[ ] **Step 1 — Install `robots-parser`**
```bash
cd goc-dev-env && npm install robots-parser
```
Verify: `node -e "require('robots-parser')" && echo ok` exits 0.

---

[ ] **Step 2 — Integrate into `wiki-scraper-script.js`**

**2a.** Add at top:
```js
const robotsParser = require('robots-parser');
```

**2b.** Update `fetchAllPageTitles(apiUrl, limit)` → `fetchAllPageTitles(apiUrl, limit, delayMs)`.
Replace `await delay(500)` (line 184) with `await delay(delayMs)`.

**2c.** Add a module-level cache and a helper before `processSingleGame`:
```js
const robotsCache = new Map();

async function fetchCrawlDelayMs(baseUrl, defaultMs = 1000) {
    if (robotsCache.has(baseUrl)) return robotsCache.get(baseUrl);
    let delayMs = defaultMs;
    try {
        const res = await fetch(`${baseUrl}/robots.txt`);
        if (res.ok) {
            const text = await res.text();
            const robots = robotsParser(`${baseUrl}/robots.txt`, text);
            const secs = robots.getCrawlDelay('*');
            if (secs !== undefined) delayMs = Math.round(secs * 1000);
        }
    } catch { /* use default */ }
    robotsCache.set(baseUrl, delayMs);
    return delayMs;
}
```

**2d.** At start of `processSingleGame`, before `checkWikiStatistics` (line 319):
```js
const baseUrl = new URL(apiUrl).origin;
const crawlDelayMs = await fetchCrawlDelayMs(baseUrl);
console.log(`🤖 ${new URL(baseUrl).hostname} — crawl-delay: ${crawlDelayMs}ms`);
```

**2e.** Pass `crawlDelayMs` to `fetchAllPageTitles` and replace the hardcoded `delay(1000)` at batch loop bottom (line 381) with `delay(crawlDelayMs)`.

Verify: dry-run with one game confirms the crawl-delay log line and no errors.
```bash
cd scripts && DRY_RUN=true FILTER_BY_GAMES=1 MAX_PAGES_PER_WIKI=5 node wiki-scraper-script.js
```

---

## Files changed
| File | Change |
|---|---|
| `package.json` | Add `robots-parser` dependency |
| `scripts/wiki-scraper-script.js` | Add `robots-parser`, inline `fetchCrawlDelayMs` helper + cache, fetch robots.txt per game, pass `crawlDelayMs` to delay calls |
