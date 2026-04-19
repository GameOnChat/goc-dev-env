const fs = require('fs').promises;

// --- Configuration ---
// List of MediaWiki API endpoints you want to scrape
const WIKI_APIS = [
    "https://eldenring.fandom.com/api.php"
];

// Limit the number of pages to fetch per wiki to avoid massive runtime for the POC
const MAX_PAGES_PER_WIKI = 50;
const OUTPUT_FILE = "gaming_lore_dataset.json";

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
 * @returns {Promise<string|null>} The page text
 */
async function fetchPageExtract(pageTitle, apiUrl) {
    // Fandom often disables the TextExtracts extension, so we fetch the raw Wikitext instead.
    // LLMs are exceptionally good at reading Wikitext (including infoboxes).
    const params = new URLSearchParams({
        action: "query",
        format: "json",
        titles: pageTitle,
        prop: "revisions",
        rvprop: "content",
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
            return "";
        }

        // Extract the wikitext (supports both modern slots and older MediaWiki formats)
        return revisions[0]?.slots?.main?.['*'] || revisions[0]?.['*'] || "";

    } catch (error) {
        console.error(`❌ Error fetching ${pageTitle} from ${apiUrl}:`, error.message);
        return null;
    }
}

/**
 * Iterates through the target wikis, dynamically fetches titles, gets extracts, and saves them to JSON.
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
            const text = await fetchPageExtract(title, apiUrl);

            if (text) {
                // Append metadata here so that in Task 2.5, when loading into pgvector,
                // you can filter by source or entity.
                dataset.push({
                    entity_name: title,
                    source: apiUrl,
                    text: text
                });
            }

            // Be polite to the API to avoid getting IP banned
            await delay(1000);
        }
    }

    // Save the array to a JSON file
    try {
        await fs.writeFile(OUTPUT_FILE, JSON.stringify(dataset, null, 4), 'utf8');
        console.log(`\n✅ Successfully saved ${dataset.length} documents to ${OUTPUT_FILE}`);
    } catch (writeError) {
        console.error(`\n❌ Failed to write JSON file:`, writeError.message);
    }
}

// Execute the script
buildDataset();