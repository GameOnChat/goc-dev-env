const { Client } = require('pg');
const Parser = require('wikiparser-node');

// --- Configuration ---
// List of MediaWiki API endpoints you want to scrape
const WIKI_APIS = [
    "https://eldenring.fandom.com/api.php"
];

// Limit the number of pages to fetch per wiki to avoid massive runtime for the POC
const MAX_PAGES_PER_WIKI = 50000;

// Configurable batch size for parallel fetching
const CONCURRENT_BATCH_SIZE = 10;

// PostgreSQL connection configuration
// Matches the settings in docker-compose.yml
const dbConfig = {
    user: process.env.POSTGRES_USER,
    host: 'localhost',
    database: process.env.POSTGRES_DB,
    password: process.env.POSTGRES_PASSWORD,
    port: 5432,
};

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
    console.log(`\n📊 Checking site statistics for ${apiUrl}...`);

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
            console.log(`   - Total Articles (Content Pages): ${stats.articles.toLocaleString()}`);
            console.log(`   - Total Pages (Including Talk, Redirects, etc.): ${stats.pages.toLocaleString()}`);
        } else {
            console.log(`   - Statistics not available.`);
        }
    } catch (error) {
        console.error(`❌ Error fetching statistics for ${apiUrl}:`, error.message);
    }
}

/**
 * Fetches a list of page titles from the given MediaWiki API, using pagination
 * to retrieve up to the specified limit.
 * @param {string} apiUrl
 * @param {number} limit
 * @returns {Promise<string[]>} Array of page titles
 */
async function fetchAllPageTitles(apiUrl, limit) {
    console.log(`\nFetching list of pages from ${apiUrl}...`);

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

            console.log(`   Fetched ${allTitles.length} titles so far...`);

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
            await delay(500);

        } catch (error) {
            console.error(`❌ Error fetching page list from ${apiUrl}:`, error.message);
            break;
        }
    }

    console.log(`✅ Found a total of ${allTitles.length} pages to scrape.`);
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
            console.warn(`⚠️ Page not found: ${pageTitle} at ${apiUrl}`);
            return null;
        }

        const revisions = pages[pageId].revisions;

        if (!revisions || revisions.length === 0) {
            console.warn(`⚠️ Revisions property for page: ${pageTitle} at ${apiUrl} is null`);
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
        console.error(`❌ Error fetching ${pageTitle} from ${apiUrl}:`, error.message);
        return null;
    }
}

/**
 * Iterates through the target wikis, dynamically fetches titles, gets extracts, and saves them to DB.
 */
async function buildDataset() {
    const dataset = [];

    // Iterate over the configured APIs
    for (const apiUrl of WIKI_APIS) {
        // 0. Fetch and display wiki statistics
        await checkWikiStatistics(apiUrl);

        // 1. Fetch the dynamic list of titles using pagination
        const pagesToScrape = await fetchAllPageTitles(apiUrl, MAX_PAGES_PER_WIKI);

        if (pagesToScrape.length === 0) continue;

        console.log(`\nStarting content extraction from ${apiUrl} (in batches of ${CONCURRENT_BATCH_SIZE})...`);

        // 2. Fetch the content in parallel batches
        for (let i = 0; i < pagesToScrape.length; i += CONCURRENT_BATCH_SIZE) {
            const batchTitles = pagesToScrape.slice(i, i + CONCURRENT_BATCH_SIZE);
            const batchNum = Math.floor(i / CONCURRENT_BATCH_SIZE) + 1;
            const totalBatches = Math.ceil(pagesToScrape.length / CONCURRENT_BATCH_SIZE);

            console.log(`\nProcessing Batch ${batchNum}/${totalBatches}...`);

            // Create an array of Promises for the current batch
            const batchPromises = batchTitles.map(async (title) => {
                console.log(`  -> Fetching: ${title}`);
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
                    console.warn(`  ⚠️ A request in the batch failed:`, outcome.reason);
                }
            }

            // Be polite to the API to avoid getting IP banned
            await delay(1000);
        }
    }

    // Save the array directly to PostgreSQL
    console.log(`\nConnecting to PostgreSQL to save ${dataset.length} documents...`);
    const client = new Client(dbConfig);

    try {
        await client.connect();

        // Note: Table creation is now handled by the docker-compose init-db.sql script.

        // Insert each document into the database
        for (const doc of dataset) {
            await client.query(
                `INSERT INTO t_fandom_documents (title, source, text, date_added, author, category) VALUES ($1, $2, $3, $4, $5, $6)`,
                [doc.title, doc.source, doc.text, doc.date_added, doc.author, doc.category]
            );
        }

        console.log(`\n✅ Successfully saved ${dataset.length} documents to PostgreSQL database!`);
    } catch (dbError) {
        console.error(`\n❌ Failed to write to database:`, dbError.message);
    } finally {
        await client.end();
    }
}

// Execute the script
buildDataset();