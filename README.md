# Shoal DB

**Open-source, object-storage-native vector and full-text (BM25) hybrid search database written in Rust**, inspired by Turbopuffer.

Shoal combines **vector search** (exact kNN and IVF), **BM25 lexical search**, **Reciprocal Rank Fusion (RRF)**, **indexed attribute filtering**, and **O(1) copy-on-write namespace branching** on top of S3-compatible object storage (MinIO / AWS S3) or local filesystem storage (`file://`), backed by a two-tier memory + NVMe cache.

---

## Architecture

```text
Client / MCP Server (Python/TS SDKs, CLI)
   │
   ▼
Shoal AI Embed Proxy (:8090)  ──► Gemini Embeddings (768d, auto-fallback + graceful BM25 degradation)
   │
   ▼
Shoal Server (:8080, Rust)    ──► Two-Tier Cache (Memory + Local Disk)
   │                                 ├─► shoal-query (BM25 + vector kNN/IVF + RRF Fusion)
   │                                 ├─► engine (WAL, Compaction, O(1) Namespace Branching)
   ▼                                 └─► segment format (Immutable Columnar/Index Segments)
Object Storage (MinIO S3 :9000 or Local Filesystem `file://`)
```

See [docs/architecture.md](docs/architecture.md) for the storage format, write path, query path and consistency model.

---

## Repository Layout

| Path | Contents |
|---|---|
| `crates/` | Rust workspace: `shoal-core` (segments, WAL, storage, text analysis), `shoal-cache`, `shoal-query`, `shoal-server` |
| `cli/` | `shoal` command-line client |
| `sdks/` | Python and TypeScript SDKs |
| `deploy/` | Docker Compose stacks, Dockerfile, embed proxy, Helm chart and Kubernetes manifests |
| `api/`, `config/` | API specification and example configuration |
| `e2e/` | End-to-end tests (Python and TypeScript) against a running stack |
| `benchmarks/`, `demos/`, `examples/` | Benchmarks and reference applications (semantic search, RAG with citations, multi-tenant isolation, observability) |
| `docs/` | Architecture, API reference, deployment, security, SDK guides |
| `docs/milestones/` | How the project was built, milestone by milestone |

The project was originally developed in six milestones (storage format → WAL/branching → query engine → server → ecosystem → reference apps). They are now merged into this single workspace; see [docs/milestones/README.md](docs/milestones/README.md).

---

## Quick Start (Local Docker Stack)

**Option A — single node, local disk (recommended to try it out):**

```bash
docker compose -f deploy/docker/docker-compose.local.yml up -d --build
```

**Option B — full stack with MinIO (S3):**

```bash
cp deploy/docker/.env.example deploy/docker/.env
# Optional: set GEMINI_API_KEY=<your-key> for automatic 768d embeddings on port 8090
docker compose -f deploy/docker/docker-compose.yml up -d --build
```

> Note: the official `minio/minio` image is no longer published on Docker Hub. If Option B fails to pull it, use Option A or point the stack at another S3-compatible store.

Endpoints:
- **AI Hybrid Proxy (auto-embeds text + BM25 + RRF)**: `http://localhost:8090` (`Authorization: Bearer dev-root-key`)
- **Shoal Core Rust API**: `http://localhost:8080`

> `dev-root-key` is a development key. Set `SHOAL_ROOT_API_KEY` to a strong secret before exposing the server.

---

## Hybrid Query Example (via Port 8090)

```bash
# Upsert document (vector is automatically generated in 768d by the AI proxy)
curl -X POST http://localhost:8090/v1/orgs/default/projects/default/namespaces/my-notes/documents \
  -H "Authorization: Bearer dev-root-key" \
  -H "Content-Type: application/json" \
  -d '{
    "documents": [{
      "id": "doc-1",
      "text": { "resumen": "Hybrid RRF combines BM25 exact keyword matching with semantic vectors" },
      "attributes": { "tipo": "session", "proyecto": "shoal" }
    }]
  }'

# Query (automatically runs BM25 + 768d vector similarity + RRF fusion)
curl -X POST http://localhost:8090/v1/orgs/default/projects/default/namespaces/my-notes/query \
  -H "Authorization: Bearer dev-root-key" \
  -H "Content-Type: application/json" \
  -d '{
    "text": { "query": "semantic keyword fusion" },
    "top_k": 5
  }'
```

---

## Text Analysis

BM25 text is folded to lowercase and stripped of accents, so `fotocromático` matches `fotocromatico`. A light Spanish stemmer also matches singular and plural forms (`monturas` ↔ `montura`) and drops common Spanish function words (`de`, `la`, `para`…). Set `SHOAL_TEXT_STEMMER=none` to keep only lowercasing and accent folding.

---

## Development

```bash
cargo build --workspace
cargo test --workspace
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). Licensed under Apache-2.0 ([LICENSE](LICENSE)).
