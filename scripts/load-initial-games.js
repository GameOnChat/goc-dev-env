require('dotenv').config({ path: process.env.ENV_FILE || '../.env' });
const { Client } = require('pg');
const fs = require('fs');
const path = require('path');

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

async function loadGamesToDatabase() {
    const dbTarget = process.env.DATABASE_URL
        ? 'using DATABASE_URL'
        : `${dbConfig.host}:${dbConfig.port}/${dbConfig.database}`;
    console.log(`\n🔌 Connecting to PostgreSQL database (${dbTarget})...`);
    const client = new Client(dbConfig);

    try {
        await client.connect();

        // Check if the t_games table exists
        const tableCheck = await client.query(`
            SELECT EXISTS (
                SELECT FROM information_schema.tables
                WHERE table_schema = 'public'
                  AND table_name = 't_games'
            );
        `);

        if (!tableCheck.rows[0].exists) {
            throw new Error("Table 't_games' does not exist. Please ensure the init-db.sql script has run.");
        }

        // Read the CSV file locally or from the environment variable path
        const csvFilePath = process.env.INITIAL_GAMES_PATH || path.join(__dirname, 'initial-games.csv');
        console.log(`📄 Reading data from ${csvFilePath}...`);

        const csvData = fs.readFileSync(csvFilePath, 'utf8');

        // Split by lines and remove any empty lines
        const lines = csvData.split('\n').filter(line => line.trim().length > 0);

        let insertedCount = 0;
        let skippedCount = 0;

        console.log(`\n⏳ Inserting games into the database...`);

        // Start from index 1 to skip the header ("title,fandom_url")
        for (let i = 1; i < lines.length; i++) {
            const line = lines[i];

            // We use the first comma to split because game titles might theoretically contain commas (though none do currently)
            // and URLs definitely don't.
            const firstCommaIndex = line.indexOf(',');

            if (firstCommaIndex === -1) continue;

            const title = line.substring(0, firstCommaIndex).trim();
            const url = line.substring(firstCommaIndex + 1).trim();

            if (title && url) {
                // The ON CONFLICT clause ensures we don't insert duplicates if this script is run multiple times
                const res = await client.query(`
                    INSERT INTO t_games (title, fandom_url)
                    VALUES ($1, $2)
                    ON CONFLICT (fandom_url) DO NOTHING
                    RETURNING id
                `, [title, url]);

                if (res.rowCount > 0) {
                    insertedCount++;
                } else {
                    skippedCount++;
                }
            }
        }

        console.log(`\n✅ Finished Processing CSV!`);
        console.log(`   - Successfully inserted: ${insertedCount} new games`);
        console.log(`   - Skipped (already exist): ${skippedCount} games`);

    } catch (error) {
        console.error(`\n❌ Failed to load games:`, error.message);
    } finally {
        await client.end();
        console.log(`🔌 Database connection closed.`);
    }
}

// Execute the loader
loadGamesToDatabase();