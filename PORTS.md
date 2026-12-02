# GameOnChat Canonical Port Map

This document defines the canonical, non-conflicting port allocation for the entire GameOnChat local development stack.

## Services

| Service | Role | Host Port | Container Port |
| --- | --- | --- | --- |
| `goc-router-agent` | Router Service / WebSocket Gateway | `3000` | `3000` |
| `goc-retriever-lore` | Lore RAG Retriever | `3001` | `3001` |
| `goc-retriever-recommender` | Recommender RAG Retriever | `3002` | `3002` |
| `goc-retriever-hardware` | Hardware RAG Retriever | `3003` | `3003` |
| `goc-lore-agent` | Lore Agent (HTTP microservice) | `3011` | `3011` |
| `goc-recommender-agent` | Recommender Agent (HTTP microservice) | `3012` | `3012` |
| `goc-hardware-agent` | Hardware Agent (HTTP microservice) | `3013` | `3013` |
| `goc-reranker` | Reranker Service | `3020` | `3020` |

## Databases (PostgreSQL + pgvector)

| Service | Domain | Host Port | Container Port |
| --- | --- | --- | --- |
| `goc-db-lore` | Lore Postgres + pgvector | `5432` | `5432` |
| `goc-db-recommender` | Recommender Postgres + pgvector | `5433` | `5432` |
| `goc-db-hardware` | Hardware Postgres + pgvector | `5434` | `5432` |

## Running Ingestion Scripts Against a Specific Database

All ingestion scripts in `scripts/` (`load-initial-games.js`, `wiki-scraper-script.js`, `document-chunker.js`, and `embedder.js`) default to loading `../.env` and connecting to `localhost:5432`, and support targeting any database instance via environment variables:

1. **Using a domain-specific env file (`ENV_FILE`)** (run from `goc-dev-env/scripts/`):
   ```bash
   ENV_FILE=../.env.lore node load-initial-games.js
   ENV_FILE=../.env.lore node wiki-scraper-script.js
   ENV_FILE=../.env.lore node document-chunker.js
   ENV_FILE=../.env.lore node embedder.js
   ```
   Use `../.env.recommender` or `../.env.hardware` to target the recommender (`5433`) or hardware (`5434`) databases.

2. **Overriding host/port directly (`POSTGRES_HOST`, `POSTGRES_PORT`)**:
   ```bash
   POSTGRES_PORT=5433 node load-initial-games.js
   ```

3. **Using a full connection string (`DATABASE_URL`)**:
   ```bash
   DATABASE_URL="postgresql://<user>:<password>@localhost:5433/<db>" node load-initial-games.js
   ```
   When `DATABASE_URL` is set, it takes precedence over individual `POSTGRES_*` variables.
