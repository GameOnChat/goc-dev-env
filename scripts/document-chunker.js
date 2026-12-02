require('dotenv').config({ path: process.env.ENV_FILE || '../.env' });
const { Pool } = require('pg');
const { Document, SentenceSplitter } = require('llamaindex');
const cliProgress = require('cli-progress');

// Configurable chunking settings
const CHUNK_SIZE = parseInt(process.env.CHUNK_SIZE || '512', 10);
const CHUNK_OVERLAP = parseInt(process.env.CHUNK_OVERLAP || '50', 10);

// Configurable maximum number of wikis/games to chunk concurrently
const MAX_CONCURRENT_GAMES = parseInt(process.env.MAX_CONCURRENT_GAMES || '3', 10);

// Verbose logging flag - suppresses detailed prints if false
const VERBOSE = process.env.VERBOSE === 'true';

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
console.log('\n--- Chunker Configuration ---');
console.log(`CHUNK_SIZE: ${CHUNK_SIZE}`);
console.log(`CHUNK_OVERLAP: ${CHUNK_OVERLAP}`);
console.log(`MAX_CONCURRENT_GAMES: ${MAX_CONCURRENT_GAMES}`);
console.log(`VERBOSE: ${VERBOSE}`);
if (process.env.DATABASE_URL) {
    console.log('DATABASE: using DATABASE_URL');
} else {
    console.log(`POSTGRES_HOST: ${dbConfig.host}`);
    console.log(`POSTGRES_PORT: ${dbConfig.port}`);
    console.log(`POSTGRES_USER: ${dbConfig.user}`);
    console.log(`POSTGRES_DB: ${dbConfig.database}`);
}
console.log('-----------------------------\n');

// Helper logging functions
function log(msg) {
    if (VERBOSE) console.log(msg);
}

function warn(msg, err) {
    if (VERBOSE) {
        if (err) console.warn(msg, err);
        else console.warn(msg);
    }
}

/**
 * Fetches games from the database.
 * @param {Pool} pool - The connected PostgreSQL pool
 * @returns {Promise<Array>} Array of game objects
 */
async function fetchGames(pool) {
    const gamesResult = await pool.query('SELECT id, title FROM t_games ORDER BY id ASC');
    const games = gamesResult.rows;

    if (games.length === 0) {
        console.log("⚠️ No games found in the t_games table.");
    }

    return games;
}

/**
 * Processes a single game by fetching its un-chunked documents,
 * splitting them with LlamaIndex, and saving the chunks to the database.
 * @param {Object} game - The game object from the database
 * @param {Pool} pool - The connected PostgreSQL pool
 * @param {Object} multibar - The CLI progress multibar instance (if not verbose)
 */
async function processSingleGameChunking(game, pool, multibar) {
    log(`\n======================================================`);
    log(`✂️  Starting chunking for: ${game.title}`);
    log(`======================================================`);

    // Find documents for this game that haven't been chunked yet.
    // We use a LEFT JOIN to skip documents we've already processed in previous runs.
    const unchunkedDocsResult = await pool.query(`
        SELECT d.id, d.title, d.category, d.text, d.source
        FROM t_fandom_documents d
        LEFT JOIN t_fandom_document_chunks c ON d.id = c.doc_id
        WHERE d.game_id = $1 AND c.id IS NULL
    `, [game.id]);

    const docs = unchunkedDocsResult.rows;

    let bar;
    if (multibar && !VERBOSE) {
        bar = multibar.create(docs.length || 1, 0, {
            gameTitle: game.title.padEnd(25),
            status: docs.length === 0 ? 'Fully Chunked ✅' : 'Chunking...'
        });
    }

    if (docs.length === 0) {
        log(`✅ All documents for ${game.title} are already chunked.`);
        if (bar) bar.update(1, { status: 'Fully Chunked ✅' });
        return;
    }

    log(`Found ${docs.length} unchunked documents for ${game.title}.`);

    // Initialize the LlamaIndex Sentence Splitter
    const splitter = new SentenceSplitter({
        chunkSize: CHUNK_SIZE,
        chunkOverlap: CHUNK_OVERLAP
    });

    for (const doc of docs) {
        if (!doc.text || doc.text.trim().length === 0) {
            if (bar) bar.increment();
            continue;
        }

        try {
            // Create a LlamaIndex Document object.
            // We inject the metadata here so it gets propagated to EVERY chunk natively.
            const llamaDoc = new Document({
                text: doc.text,
                metadata: {
                    game_id: game.id,
                    game_title: game.title,
                    doc_id: doc.id,
                    page_title: doc.title,
                    category: doc.category,
                    source: doc.source
                }
            });

            // Split into chunks (Nodes) based on sentence boundaries
            const nodes = splitter.getNodesFromDocuments([llamaDoc]);

            // Save chunks to DB
            for (const node of nodes) {
                // The chunk column holds the raw text and its associated metadata context
                const chunkData = {
                    text: node.text,
                    metadata: node.metadata
                };
            await pool.query(`
                    INSERT INTO t_fandom_document_chunks (doc_id, game_id, chunk)
                    VALUES ($1, $2, $3)
                `, [doc.id, game.id, chunkData]);
            }
        } catch (err) {
            warn(`❌ Failed to chunk document ${doc.title} (${doc.id}):`, err.message);
        }

        if (bar) bar.increment();
    }

    if (bar) bar.update(docs.length, { status: 'Completed ✅' });
    log(`✅ Successfully finished chunking documents for ${game.title}!`);
}

/**
 * Iterates through the games, fetches their documents, and chunks them.
 */
async function buildChunks() {
    console.log(`\n🔌 Connecting to PostgreSQL to start chunking process...`);
    const pool = new Pool(dbConfig);

    try {
        const games = await fetchGames(pool);

        if (games.length === 0) {
            return;
        }

        console.log(`✅ Found ${games.length} games to process.`);

        if (!VERBOSE) {
            console.log(`🚀 Chunking in batches of ${MAX_CONCURRENT_GAMES} to maintain stable output...\n`);
        }

        // Process games in distinct concurrent batches exactly like the scraper
        for (let i = 0; i < games.length; i += MAX_CONCURRENT_GAMES) {
            const gameBatch = games.slice(i, i + MAX_CONCURRENT_GAMES);

            let multibar;
            if (!VERBOSE) {
                multibar = new cliProgress.MultiBar({
                    format: '{gameTitle} |{bar}| {percentage}% || {value}/{total} Docs || {status}',
                    barCompleteChar: '\u2588',
                    barIncompleteChar: '\u2591',
                    hideCursor: true,
                    clearOnComplete: false
                });
            }

            const gamePromises = gameBatch.map(async (game) => {
                try {
                    await processSingleGameChunking(game, pool, multibar);
                } catch (err) {
                    warn(`❌ Failed to completely process ${game.title}`, err.message);
                }
            });

            await Promise.allSettled(gamePromises);

            if (!VERBOSE && multibar) {
                multibar.stop();
            }
        }

        console.log(`\n🎉 All document chunking finished successfully!`);

    } catch (err) {
        console.error(`\n❌ Script failed:`, err.message);
    } finally {
        await pool.end();
    }
}

// Execute the script
buildChunks();