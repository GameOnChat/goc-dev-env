require('dotenv').config({ path: process.env.ENV_FILE || '../.env' });
const { Pool } = require('pg');
const { OpenAIEmbedding } = require('@llamaindex/openai');
const cliProgress = require('cli-progress');

// Configurable settings
// Batch size determines how many chunks we send to OpenAI in a single API call
const EMBEDDING_BATCH_SIZE = parseInt(process.env.EMBEDDING_BATCH_SIZE || '100', 10);
const MAX_CONCURRENT_GAMES = parseInt(process.env.MAX_CONCURRENT_GAMES || '3', 10);
const VERBOSE = process.env.VERBOSE === 'true';
const EMBEDDING_DIMENSIONS = parseInt(process.env.EMBEDDING_DIMENSIONS || '384', 10);

// Check for OpenAI API Key
if (!process.env.OPENAI_API_KEY) {
    console.error("\n❌ ERROR: OPENAI_API_KEY is missing! Please add it to your .env file.");
    process.exit(1);
}

// Initialize the OpenAI Embedding Model
// We specifically request 384 dimensions to match our Postgres schema
const embedModel = new OpenAIEmbedding({
    model: "text-embedding-3-small",
    dimensions: EMBEDDING_DIMENSIONS,
});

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

console.log('\n--- Embedder Configuration ---');
console.log(`EMBEDDING_BATCH_SIZE: ${EMBEDDING_BATCH_SIZE}`);
console.log(`MAX_CONCURRENT_GAMES: ${MAX_CONCURRENT_GAMES}`);
console.log(`DIMENSIONS: ${EMBEDDING_DIMENSIONS}`);
console.log(`VERBOSE: ${VERBOSE}`);
if (process.env.DATABASE_URL) {
    console.log('DATABASE: using DATABASE_URL');
} else {
    console.log(`POSTGRES_HOST: ${dbConfig.host}`);
    console.log(`POSTGRES_PORT: ${dbConfig.port}`);
    console.log(`POSTGRES_USER: ${dbConfig.user}`);
    console.log(`POSTGRES_DB: ${dbConfig.database}`);
}
console.log('------------------------------\n');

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

// Helper function to pause execution and avoid API rate limits
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Fetches games from the database.
 * @param {Pool} pool - The connected PostgreSQL pool
 * @returns {Promise<Array>} Array of game objects
 */
async function fetchGames(pool) {
    const gamesResult = await pool.query('SELECT id, title FROM t_games ORDER BY id ASC');
    return gamesResult.rows;
}

/**
 * Processes a single game by finding chunks missing embeddings,
 * sending them to OpenAI in batches, and updating the database.
 * @param {Object} game - The game object from the database
 * @param {Pool} pool - The connected PostgreSQL pool
 * @param {Object} multibar - The CLI progress multibar instance
 */
async function processSingleGameEmbeddings(game, pool, multibar) {
    log(`\n======================================================`);
    log(`🧠 Starting embeddings for: ${game.title}`);
    log(`======================================================`);

    // Fetch chunks for this game that DO NOT have an embedding yet
    // This allows the script to safely resume if it crashes or is stopped
    const unembeddedChunksResult = await pool.query(`
        SELECT id, chunk->>'text' as text
        FROM t_fandom_document_chunks
        WHERE game_id = $1 AND embedding IS NULL
    `, [game.id]);

    const chunks = unembeddedChunksResult.rows;

    let bar;
    if (multibar && !VERBOSE) {
        bar = multibar.create(chunks.length || 1, 0, {
            gameTitle: game.title.padEnd(25),
            status: chunks.length === 0 ? 'Fully Embedded ✅' : 'Embedding...'
        });
    }

    if (chunks.length === 0) {
        log(`✅ All chunks for ${game.title} already have embeddings.`);
        if (bar) bar.update(1, { status: 'Fully Embedded ✅' });
        return;
    }

    log(`Found ${chunks.length} chunks needing embeddings for ${game.title}.`);

    // Process in batches to respect API limits and optimize network calls
    for (let i = 0; i < chunks.length; i += EMBEDDING_BATCH_SIZE) {
        const batch = chunks.slice(i, i + EMBEDDING_BATCH_SIZE);
        const batchTexts = batch.map(c => c.text);

        let retries = 3;
        let success = false;

        while (!success && retries > 0) {
            try {
                // Get embeddings from OpenAI for the whole batch at once
                const embeddings = await embedModel.getTextEmbeddings(batchTexts);

                // Update the database with the new embeddings
                const updatePromises = batch.map((item, index) => {
                    // pgvector expects embeddings in a bracketed array format like '[0.1, 0.2, ...]'
                    const vectorStr = `[${embeddings[index].join(',')}]`;
                    return pool.query(`
                        UPDATE t_fandom_document_chunks 
                        SET embedding = $1 
                        WHERE id = $2
                    `, [vectorStr, item.id]);
                });

                await Promise.all(updatePromises);

                if (bar) bar.increment(batch.length);
                success = true;

            } catch (err) {
                const isRateLimit = err.status === 429 || err.statusCode === 429 || (err.message && err.message.includes('429')) || (err.message && err.message.toLowerCase().includes('rate limit'));

                if (isRateLimit) {
                    retries--;
                    if (retries > 0) {
                        warn(`⚠️ Rate limit hit for ${game.title}. Cooling down for 3s... (${retries} retries left)`);
                        await delay(3000);
                    } else {
                        warn(`❌ Failed to embed batch for ${game.title} after retries:`, err.message);
                    }
                } else {
                    warn(`❌ Non-retriable error for ${game.title}:`, err.message);
                    break; // Exit the while loop to skip retries for non-rate limit errors
                }
            }
        }
    }

    if (bar) bar.update(chunks.length, { status: 'Completed ✅' });
    log(`✅ Successfully finished embedding chunks for ${game.title}!`);
}

/**
 * Main execution function
 */
async function buildEmbeddings() {
    console.log(`\n🔌 Connecting to PostgreSQL to start embedding process...`);
    const pool = new Pool(dbConfig);

    try {
        const games = await fetchGames(pool);

        if (games.length === 0) {
            console.log("⚠️ No games found in the t_games table.");
            return;
        }

        console.log(`✅ Found ${games.length} games to process.`);

        if (!VERBOSE) {
            console.log(`🚀 Processing in batches of ${MAX_CONCURRENT_GAMES} to maintain stable output...\n`);
        }

        // Process games in distinct concurrent batches
        for (let i = 0; i < games.length; i += MAX_CONCURRENT_GAMES) {
            const gameBatch = games.slice(i, i + MAX_CONCURRENT_GAMES);

            let multibar;
            if (!VERBOSE) {
                multibar = new cliProgress.MultiBar({
                    format: '{gameTitle} |{bar}| {percentage}% || {value}/{total} Chunks || {status}',
                    barCompleteChar: '\u2588',
                    barIncompleteChar: '\u2591',
                    hideCursor: true,
                    clearOnComplete: false
                });
            }

            const gamePromises = gameBatch.map(async (game) => {
                try {
                    await processSingleGameEmbeddings(game, pool, multibar);
                } catch (err) {
                    warn(`❌ Failed to completely process ${game.title}`, err.message);
                }
            });

            await Promise.allSettled(gamePromises);

            if (!VERBOSE && multibar) {
                multibar.stop();
            }
        }

        console.log(`\n🎉 All document embeddings finished successfully!`);

    } catch (err) {
        console.error(`\n❌ Script failed:`, err.message);
    } finally {
        await pool.end();
    }
}

// Execute the script
buildEmbeddings();