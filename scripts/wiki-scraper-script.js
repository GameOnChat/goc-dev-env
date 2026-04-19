const { Client } = require('pg');

// --- Configuration ---
// List of MediaWiki API endpoints you want to scrape
const WIKI_APIS = [
    "https://eldenring.fandom.com/api.php"
];

// Limit the number of pages to fetch per wiki to avoid massive runtime for the POC
const MAX_PAGES_PER_WIKI = 50;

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
 * Fetches a list of page titles from the given MediaWiki API.
 * @param {string} apiUrl
 * @param {number} limit
 * @returns {Promise<string[]>} Array of page titles
 */
async function fetchAllPageTitles(apiUrl, limit) {
    console.log(`\nFetching list of pages from ${apiUrl}...`);

    // apnamespace "0" ensures we only get main articles, not user profiles or templates
    const params = new URLSearchParams({
        action: "query",
        format: "json",
        list: "allpages",
        aplimit: limit.toString(),
        apnamespace: "0"
    });

    try {
        const response = await fetch(`${apiUrl}?${params.toString()}`);
        if (!response.ok) {
            throw new Error(`HTTP error! status: ${response.status}`);
        }

        const data = await response.json();
        const pages = data?.query?.allpages || [];

        const titles = pages.map(page => page.title);
        console.log(`✅ Found ${titles.length} pages to scrape.`);

        return titles;
    } catch (error) {
        console.error(`❌ Error fetching page list from ${apiUrl}:`, error.message);
        return [];
    }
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
        const text = revision?.slots?.main?.['*'] || revision?.['*'] || "";
        const author = revision?.user || "Unknown";
        const timestamp = revision?.timestamp || new Date().toISOString();

        // Extract and format the categories
        const categoryList = pages[pageId].categories || [];
        const category = categoryList.length > 0
            ? categoryList.map(c => c.title.replace('Category:', '')).join(', ').substring(0, 250) // Cap to 250 chars for the DB VARCHAR
            : "Unknown";

        return { text, author, timestamp, category };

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
        // 1. Fetch the dynamic list of titles
        const pagesToScrape = await fetchAllPageTitles(apiUrl, MAX_PAGES_PER_WIKI);

        if (pagesToScrape.length === 0) continue;

        console.log(`\nStarting content extraction from ${apiUrl}...`);

        // 2. Fetch the content for each title
        for (const title of pagesToScrape) {
            console.log(`Fetching: ${title}`);
            const pageData = await fetchPageExtract(title, apiUrl);

            if (pageData && pageData.text) {
                // Append metadata here so that in Task 2.5, when loading into pgvector,
                // you can filter by source or entity.
                dataset.push({
                    title: title,
                    source: apiUrl,
                    text: pageData.text,
                    date_added: pageData.timestamp,
                    author: pageData.author,
                    category: pageData.category
                });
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