\set db `echo $POSTGRES_DB`
\set pguser `echo $POSTGRES_USER`
-- Explicitly grant privileges to the environment user
GRANT ALL PRIVILEGES ON DATABASE :db TO :pguser;

-- 1. Enable pgvector
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Create t_games table (Moved up to be referenced by foreign keys)
CREATE TABLE IF NOT EXISTS t_games (
                                       id BIGSERIAL PRIMARY KEY,
                                       title VARCHAR(255) NOT NULL,
                                       fandom_url VARCHAR(255) UNIQUE NOT NULL,
                                       last_time_scraped TIMESTAMP
);

-- 3. Main documents table (Adapted to match our wiki scraper output)
CREATE TABLE IF NOT EXISTS t_fandom_documents (
                                                  id BIGSERIAL PRIMARY KEY,
                                                  game_id BIGINT REFERENCES t_games(id) ON DELETE CASCADE,
                                                  title VARCHAR(255),
                                                  source VARCHAR(255),
                                                  text TEXT,
                                                  date_added TIMESTAMP,
                                                  author VARCHAR(255),
                                                  category VARCHAR(255),
                                                  created_at TIMESTAMP DEFAULT NOW()
);

-- 4. Document chunks table for embeddings
CREATE TABLE IF NOT EXISTS t_fandom_document_chunks (
                                                        id BIGSERIAL PRIMARY KEY,
                                                        doc_id BIGSERIAL NOT NULL REFERENCES t_fandom_documents(id) ON DELETE CASCADE,
                                                        game_id BIGINT REFERENCES t_games(id) ON DELETE CASCADE,
                                                        chunk JSONB,
    -- OpenAI text-embedding-3-small outputs 1536 dimensions
                                                        embedding VECTOR(1536),
                                                        created_at TIMESTAMP DEFAULT NOW()
);

-- 5. Create HNSW index for fast vector similarity search
CREATE INDEX ON t_fandom_document_chunks USING hnsw (embedding vector_ip_ops) WITH (m = 16, ef_construction = 128);

-- 6. Grant permissions to the user defined in environment variables
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA PUBLIC TO :pguser;
GRANT ALL ON ALL SEQUENCES IN SCHEMA PUBLIC TO :pguser;