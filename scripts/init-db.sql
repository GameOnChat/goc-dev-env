-- Initialize the database tables based on the RAG example

-- Note: The database and user are already created by docker-compose environment variables.
-- If you want to use the exact names from the example, you would uncomment these:
-- CREATE DATABASE ragdb;
-- CREATE USER ragu WITH ENCRYPTED PASSWORD 'ragpassword';
-- GRANT ALL PRIVILEGES ON DATABASE ragdb TO ragu;
-- \c ragdb

-- 1. Enable pgvector
CREATE EXTENSION IF NOT EXISTS vector;

-- 2. Main documents table (Adapted to match our wiki scraper output)
CREATE TABLE IF NOT EXISTS t_fandom_documents (
                                                  id BIGSERIAL PRIMARY KEY,
                                                  title VARCHAR(255),
    source VARCHAR(255),
    text TEXT,
    date_added TIMESTAMP,
    author VARCHAR(255),
    category VARCHAR(255),
    created_at TIMESTAMP DEFAULT NOW()
    );

-- 3. Document chunks table for embeddings
CREATE TABLE IF NOT EXISTS t_fandom_document_chunks (
                                                        id BIGSERIAL PRIMARY KEY,
                                                        doc_id BIGSERIAL NOT NULL REFERENCES t_fandom_documents(id),
    chunk JSONB,
    -- OpenAI text-embedding-3-small outputs 1536 dimensions
    embedding VECTOR(1536),
    created_at TIMESTAMP DEFAULT NOW()
    );

-- 4. Create HNSW index for fast vector similarity search
CREATE INDEX ON t_fandom_document_chunks USING hnsw (embedding vector_ip_ops) WITH (m = 16, ef_construction = 128);

-- 5. Grant permissions to the user defined in docker-compose
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA PUBLIC TO ragu;
GRANT ALL ON ALL SEQUENCES IN SCHEMA PUBLIC TO ragu;