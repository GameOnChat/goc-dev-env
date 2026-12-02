require('dotenv').config({ path: process.env.ENV_FILE || '../.env' });
const { Pool } = require('pg'); // Upgraded to Pool for concurrent connections
const Parser = require('wikiparser-node');
const cliProgress = require('cli-progress');
const robotsParser = require('robots-parser');

// Limit the number of pages to fetch per wiki to avoid massive runtime for the POC
const MAX_PAGES_PER_WIKI = parseInt(process.env.MAX_PAGES_PER_WIKI || '5000', 10);

// Configurable batch size for parallel page fetching inside a single wiki
const CONCURRENT_BATCH_SIZE = parseInt(process.env.CONCURRENT_BATCH_SIZE || '10', 10);

// Configurable maximum number of wikis/games to scrape concurrently
// (Prevents terminal UI from glitching out and network from flooding)
const MAX_CONCURRENT_GAMES = parseInt(process.env.MAX_CONCURRENT_GAMES || '3', 10);

// Verbose logging flag - suppresses detailed prints if false
const VERBOSE = process.env.VERBOSE === 'true';
const parsedFilterByGames = (process.env.FILTER_BY_GAMES || '')
    .split(',')
    .map(id => id.trim())
    .filter(id => id.length > 0);
const FILTER_BY_GAMES = parsedFilterByGames.length > 0 ? parsedFilterByGames : null;
const DRY_RUN = process.env.DRY_RUN === 'true';

// PostgreSQL connection configuration
// Supports DATABASE_URL or individual POSTGRES_* variables (defaults match docker-compose.yml)
const dbConfig = process.env.DATABASE_URL
    ? { connectionString: process.env.DATABASE_URL }
    : {
        user: process.env.POSTGRES_USER,
        host: process.env.POSTGRES_HOST || 'localhost',
        database: process.env.POSTGRES_DB,
        password: process.env.POSTGRES_PASSWORD,
        port: parseInt(process.env.POSTGRES_PORT || '5432', 10),
    };

// Print non-sensitive environment variables and configuration at startup
console.log('\n--- Script Configuration ---');
console.log(`MAX_PAGES_PER_WIKI: ${MAX_PAGES_PER_WIKI}`);
console.log(`CONCURRENT_BATCH_SIZE: ${CONCURRENT_BATCH_SIZE}`);
console.log(`MAX_CONCURRENT_GAMES: ${MAX_CONCURRENT_GAMES}`);
console.log(`VERBOSE: ${VERBOSE}`);
console.log(`FILTER_BY_GAMES: ${FILTER_BY_GAMES ? FILTER_BY_GAMES.join(', ') : 'none'}`);
if (process.env.DATABASE_URL) {
    console.log('DATABASE: using DATABASE_URL');
} else {
    console.log(`POSTGRES_HOST: ${dbConfig.host}`);
    console.log(`POSTGRES_PORT: ${dbConfig.port}`);
    console.log(`POSTGRES_USER: ${dbConfig.user}`);
    console.log(`POSTGRES_DB: ${dbConfig.database}`);
}
console.log('----------------------------\n');

// Helper logging functions to respect the VERBOSE flag
function log(msg) {
    if (VERBOSE) console.log(msg);
}

function warn(msg, err) {
    if (VERBOSE) {
        if (err) console.warn(msg, err);
        else console.warn(msg);
    }
}

// Helper function to pause execution and avoid API rate limits
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Cleans raw WikiText by stripping out complex templates (like Infoboxes),
 * HTML tags, and citations before it gets parsed into pure text.
 * @param {string} text
 * @returns {string} Cleaned text
 */
function cleanWikiText(text) {
    if (!text) return "";

    let cleaned = text;

    // Remove HTML comments
    cleaned = cleaned.replaceAll(/<!--[\s\S]*?-->/g, '');

    // Remove <ref> tags and citations
    cleaned = cleaned.replaceAll(/<ref[^>]*>[\s\S]*?<\/ref>/g, '');
    cleaned = cleaned.replaceAll(/<ref[^>]*\/>/g, '');

    // Remove headers
    cleaned = cleaned.replaceAll(/^(==).*(==)$/gm, '');
    cleaned = cleaned.replaceAll(/^(\[\[Category:).*(]])$/gm, '');

    // Recursively remove Wiki templates {{...}} like Infobox_Item, About, etc.
    // A loop is used to properly strip out nested templates (e.g., {{Infobox {{Nested}} }})
    let prev;
    do {
        prev = cleaned;
        cleaned = cleaned.replaceAll(/\{\{[^{}]*\}\}/g, '');
    } while (cleaned !== prev);

    // Remove file and image embeds that just add noise
    cleaned = cleaned.replaceAll(/\[\[(?:File|Image):[^\]]*\]\]/gi, '');

    return cleaned;
}

/**
 * Checks and logs the overall statistics of the given MediaWiki site.
 * @param {string} apiUrl
 */
async function checkWikiStatistics(apiUrl) {
    log(`\n📊 Checking site statistics for ${apiUrl}...`);

    const params = new URLSearchParams({
        action: "query",
        meta: "siteinfo",
        siprop: "statistics",
        format: "json"
    });

    try {
        const response = await fetch(`${apiUrl}?${params.toString()}`);
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        const stats = data?.query?.statistics;

        if (stats) {
            log(`   - Total Articles (Content Pages): ${stats.articles.toLocaleString()}`);
            log(`   - Total Pages (Including Talk, Redirects, etc.): ${stats.pages.toLocaleString()}`);
        } else {
            log(`   - Statistics not available.`);
        }
    } catch (error) {
        warn(`❌ Error fetching statistics for ${apiUrl}:`, error.message);
    }
}

/**
 * Fetches a list of page titles from the given MediaWiki API, using pagination
 * to retrieve up to the specified limit.
 * @param {string} apiUrl
 * @param {number} limit
 * @returns {Promise<string[]>} Array of page titles
 */
async function fetchAllPageTitles(apiUrl, limit, delayMs = 1000) {
    log(`\nFetching list of pages from ${apiUrl}...`);

    let allTitles = [];
    let apcontinue = null;

    // MediaWiki limits queries to 500 for standard users
    const batchLimit = Math.min(limit, 500);

    while (allTitles.length < limit) {
        // apnamespace "0" ensures we only get main articles, not user profiles or templates
        const params = new URLSearchParams({
            action: "query",
            format: "json",
            list: "allpages",
            aplimit: batchLimit.toString(),
            apnamespace: "0"
        });

        if (apcontinue) {
            params.append("apcontinue", apcontinue);
        }

        try {
            const response = await fetch(`${apiUrl}?${params.toString()}`);
            if (!response.ok) {
                throw new Error(`HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            const pages = data?.query?.allpages || [];

            const titles = pages.map(page => page.title);
            allTitles = allTitles.concat(titles);

            log(`   Fetched ${allTitles.length} titles so far...`);

            // Check if there are more pages to fetch
            if (data.continue && data.continue.apcontinue) {
                apcontinue = data.continue.apcontinue;
            } else {
                break; // No more pages
            }

            // If we've reached or exceeded our desired limit, trim and break
            if (allTitles.length >= limit) {
                allTitles = allTitles.slice(0, limit);
                break;
            }

            // Small delay to be polite during pagination loops
            await delay(delayMs);

        } catch (error) {
            warn(`❌ Error fetching page list from ${apiUrl}:`, error.message);
            break;
        }
    }

    log(`✅ Found a total of ${allTitles.length} pages to scrape.`);
    return allTitles;
}

/**
 * Hits the MediaWiki API to get the text content of a specific page.
 * @param {string} pageTitle
 * @param {string} apiUrl
 * @returns {Promise<Object|null>} Object containing text, author, timestamp, and categories
 */
async function fetchPageExtract(pageTitle, apiUrl) {
    // Fandom often disables the TextExtracts extension, so we fetch the raw Wikitext instead.
    // We are now also fetching user (author), timestamp (date_added), and categories.
    const params = new URLSearchParams({
        action: "query",
        format: "json",
        titles: pageTitle,
        prop: "revisions|categories", // Added categories
        rvprop: "content|user|timestamp",
        cllimit: "max", // Fetch as many categories as possible
        redirects: "1"    // Resolves redirects automatically
    });

    const url = `${apiUrl}?${params.toString()}`;

    try {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        const pages = data?.query?.pages;

        if (!pages) return null;

        // The API returns data nested inside a dynamic page ID key
        const pageId = Object.keys(pages)[0];

        if (pageId === "-1") {
            warn(`⚠️ Page not found: ${pageTitle} at ${apiUrl}`);
            return null;
        }

        const revisions = pages[pageId].revisions;

        if (!revisions || revisions.length === 0) {
            warn(`⚠️ Revisions property for page: ${pageTitle} at ${apiUrl} is null`);
            return null;
        }

        const revision = revisions[0];

        // Extract the wikitext (supports both modern slots and older MediaWiki formats)
        const rawText = revision?.slots?.main?.['*'] || revision?.['*'] || "";

        // 1. Pre-process to remove heavy WikiMedia noise (Infoboxes, tables, references)
        const preCleanedText = cleanWikiText(rawText);

        // 2. Parse the remaining wikitext to pure text
        // 3. Remove excessive empty lines left behind by deleted templates
        const parsedText = Parser.parse(preCleanedText).text()
            .replace(/\n\s*\n/g, '\n\n')
            .trim();

        const author = revision?.user || "Unknown";
        const timestamp = revision?.timestamp || new Date().toISOString();

        // Extract and format the categories
        const categoryList = pages[pageId].categories || [];
        const category = categoryList.length > 0
            ? categoryList.map(c => c.title.replace('Category:', '')).join(', ').substring(0, 250) // Cap to 250 chars for the DB VARCHAR
            : "Unknown";

        return { text: parsedText, author, timestamp, category };

    } catch (error) {
        warn(`❌ Error fetching ${pageTitle} from ${apiUrl}:`, error.message);
        return null;
    }
}

/**
 * Fetches games to scrape from the database, prioritizing those that
 * have never been scraped or were scraped longest ago.
 * @param {Pool} pool - The connected PostgreSQL pool
 * @returns {Promise<Array>} Array of game objects to scrape
 */
async function fetchGamesToScrape(pool) {
    const gamesResult = await pool.query('SELECT id, title, fandom_url FROM t_games ORDER BY last_time_scraped NULLS FIRST');
    const games = gamesResult.rows;

    if (games.length === 0) {
        console.log("⚠️ No games found in the t_games table. Please insert some games into the database first.");
    }

    if (!FILTER_BY_GAMES) {
        return games;
    } else {
        return games.filter(game => FILTER_BY_GAMES.includes(String(game.id).trim()));
    }
}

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

/**
 * Processes a single game by fetching its pages, extracting content in batches,
 * and saving the documents to the database.
 * @param {Object} game - The game object from the database
 * @param {Pool} pool - The connected PostgreSQL pool
 * @param {Object} multibar - The CLI progress multibar instance (if not verbose)
 */
async function processSingleGame(game, pool, multibar) {
    const apiUrl = game.fandom_url;
    log(`\n======================================================`);
    log(`🎮 Starting extraction for: ${game.title}`);
    log(`======================================================`);

    const baseUrl = new URL(apiUrl).origin;
    const crawlDelayMs = await fetchCrawlDelayMs(baseUrl);
    console.log(`🤖 ${new URL(baseUrl).hostname} — crawl-delay: ${crawlDelayMs}ms`);

    let bar;
    if (multibar && !VERBOSE) {
        // Create an initial indeterminate bar while we fetch the titles
        bar = multibar.create(100, 0, { gameTitle: game.title.padEnd(25), status: 'Fetching Titles...' });
    }

    // We now scope the dataset array PER GAME to avoid out-of-memory errors
    // when scraping hundreds of wikis.
    const dataset = [];

    // 0. Fetch and display wiki statistics
    await checkWikiStatistics(apiUrl);

    // 1. Fetch the dynamic list of titles using pagination
    const pagesToScrape = await fetchAllPageTitles(apiUrl, MAX_PAGES_PER_WIKI, crawlDelayMs);

    if (pagesToScrape.length === 0) {
        // Mark as scraped even if empty so we don't infinitely retry a broken wiki
        await pool.query('UPDATE t_games SET last_time_scraped = CURRENT_TIMESTAMP WHERE id = $1', [game.id]);
        if (bar) bar.update(100, { status: 'Empty/Skipped' });
        return;
    }

    if (bar) {
        // Now that we know how many pages to scrape, update the bar's total
        bar.setTotal(pagesToScrape.length);
        bar.update(0, { status: 'Scraping Pages...' });
    }

    log(`\nStarting content extraction from ${apiUrl} (in batches of ${CONCURRENT_BATCH_SIZE})...`);

    // 2. Fetch the content in parallel batches
    for (let i = 0; i < pagesToScrape.length; i += CONCURRENT_BATCH_SIZE) {
        const batchTitles = pagesToScrape.slice(i, i + CONCURRENT_BATCH_SIZE);
        const batchNum = Math.floor(i / CONCURRENT_BATCH_SIZE) + 1;
        const totalBatches = Math.ceil(pagesToScrape.length / CONCURRENT_BATCH_SIZE);

        log(`\nProcessing Batch ${batchNum}/${totalBatches}...`);

        // Create an array of Promises for the current batch
        const batchPromises = batchTitles.map(async (title) => {
            log(`  -> Fetching: ${title}`);
            const pageData = await fetchPageExtract(title, apiUrl);

            if (pageData && pageData.text) {
                return {
                    title: title,
                    source: apiUrl,
                    text: pageData.text,
                    date_added: pageData.timestamp,
                    author: pageData.author,
                    category: pageData.category
                };
            }
            return null; // Return null if fetching failed or text is empty
        });

        // Wait for all requests in the current batch to settle (resolve or reject)
        const batchResults = await Promise.allSettled(batchPromises);

        // Extract successful results and push valid data into our dataset
        for (const outcome of batchResults) {
            if (outcome.status === 'fulfilled' && outcome.value) {
                dataset.push(outcome.value);
            } else if (outcome.status === 'rejected') {
                warn(`  ⚠️ A request in the batch failed:`, outcome.reason);
            }
        }

        // Update the progress bar for this specific game
        if (bar) bar.increment(batchTitles.length);

        // Be polite to the API — honor robots.txt crawl-delay
        await delay(crawlDelayMs);
    }

    // 3. Save the current game's dataset directly to PostgreSQL
    if (dataset.length > 0) {
        if (bar) bar.update(pagesToScrape.length, { status: 'Saving to DB...' });

        if (DRY_RUN) {
            log(`\nSaving ${dataset.length} documents for ${game.title} to database... (dry run)`);
            log(`✅ Successfully saved documents for ${game.title}! (dry run)`);
        } else {

            log(`\nSaving ${dataset.length} documents for ${game.title} to database...`);

            for (const doc of dataset) {
                await pool.query(
                    `INSERT INTO t_fandom_documents (game_id, title, source, text, date_added, author, category)
                     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
                    [game.id, doc.title, doc.source, doc.text, doc.date_added, doc.author, doc.category]
                );
            }

            log(`✅ Successfully saved documents for ${game.title}!`);
        }
    }

    // 4. Update the last_time_scraped timestamp for this game
    await pool.query('UPDATE t_games SET last_time_scraped = CURRENT_TIMESTAMP WHERE id = $1', [game.id]);

    if (bar) bar.update(pagesToScrape.length, { status: 'Completed ✅' });
}

/**
 * Iterates through the target wikis, dynamically fetches titles, gets extracts, and saves them to DB.
 */
async function buildDataset() {
    console.log(`\nConnecting to PostgreSQL to fetch target games...`);
    const pool = new Pool(dbConfig);

    try {
        const games = await fetchGamesToScrape(pool);

        if (games.length === 0) {
            return;
        }

        console.log(`✅ Found ${games.length} games to process.`);

        if (!VERBOSE) {
            console.log(`🚀 Processing in batches of ${MAX_CONCURRENT_GAMES} to maintain stable output...\n`);
        }

        // Process games in distinct, limited concurrent batches.
        // This prevents the terminal multibar from creating 100 rows at once
        // and overflowing the terminal buffer causing scattered output.
        for (let i = 0; i < games.length; i += MAX_CONCURRENT_GAMES) {
            const gameBatch = games.slice(i, i + MAX_CONCURRENT_GAMES);

            let multibar;
            if (!VERBOSE) {
                // Create a new MultiBar ONLY for the current batch
                multibar = new cliProgress.MultiBar({
                    format: '{gameTitle} |{bar}| {percentage}% || {value}/{total} Pages || {status}',
                    barCompleteChar: '\u2588',
                    barIncompleteChar: '\u2591',
                    hideCursor: true,
                    clearOnComplete: false // Leave the completed batch on screen to form a history log
                });
            }

            const gamePromises = gameBatch.map(async (game) => {
                try {
                    await processSingleGame(game, pool, multibar);
                } catch (err) {
                    warn(`❌ Failed to completely process ${game.title}`, err.message);
                }
            });

            await Promise.allSettled(gamePromises);

            // Stop the multibar for this batch so it stops trying to redraw old rows
            if (!VERBOSE && multibar) {
                multibar.stop();
            }
        }

        console.log(`\n🎉 All games processed successfully!`);

    } catch (err) {
        console.error(`\n❌ Script failed:`, err.message);
    } finally {
        await pool.end();
    }
}

// Execute the script
buildDataset();